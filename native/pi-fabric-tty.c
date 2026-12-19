/*
 * pi-fabric-tty.c — Zero-heap POSIX native TTY proxy client for pi-fabric.
 *
 * Connects to (or lazily starts) a sharded shared Pi-Fabric Interactive Host
 * Daemon over an AF_UNIX socket using Binary v2 framing ("PFU2"), puts the
 * local terminal into POSIX raw mode, bridges stdin/stdout/SIGWINCH/SIGTSTP/
 * SIGCONT/SIGTERM/SIGHUP and Ctrl+G external editor ($VISUAL/$EDITOR), and
 * falls back via execvp("node", ...) for subcommands, non-TTY invocations, or
 * unreachable hosts.
 *
 * Memory safety invariants:
 *   - ZERO dynamic heap allocation (malloc/calloc/realloc/free forbidden at
 *     compile time).
 *   - Every buffer write uses explicit capacity-checked appends.
 *   - Arbitrary-size OUTPUT and OPEN_EDITOR payloads stream in fixed 64 KiB
 *     static chunks (constant RSS regardless of terminal output bursts).
 *   - Signal handling uses an async-signal-safe self-pipe.
 *   - Compiled with -std=c11 -Wall -Wextra -Werror -Wconversion -Wshadow
 *     -fstack-protector-strong and verified under ASan + UBSan.
 */

#if defined(__APPLE__)
#define _DARWIN_C_SOURCE 1
#else
#define _XOPEN_SOURCE 700
#endif

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <pthread.h>
#elif defined(__linux__)
#include <sys/prctl.h>
#endif

/* Enforce zero-heap invariant at compile time. */
#define malloc  PI_FABRIC_FORBIDDEN_MALLOC
#define calloc  PI_FABRIC_FORBIDDEN_CALLOC
#define realloc PI_FABRIC_FORBIDDEN_REALLOC
#define free    PI_FABRIC_FORBIDDEN_FREE
#define strdup  PI_FABRIC_FORBIDDEN_STRDUP
#define strndup PI_FABRIC_FORBIDDEN_STRNDUP

/* Protocol v2 constants (must match src/cli/host/protocol.ts). */
#define PFU2_MAGIC_LEN            4u
#define PFU2_PROTO_VERSION        2u
#define PFU2_MAX_FRAME_BYTES      (32u * 1024u * 1024u)
#define PFU2_DEFAULT_MAX_SHARDS   8
#define PFU2_MAX_SHARDS_CAP       64
#define PFU2_DEFAULT_MAX_WINDOWS  256
#define PFU2_STARTUP_TIMEOUT_MS   20000
#define PFU2_LOCK_STALE_SEC       15

enum {
    TAG_C_AUTH          = 0x01,
    TAG_C_ATTACH        = 0x02,
    TAG_C_INPUT         = 0x03,
    TAG_C_RESIZE        = 0x04,
    TAG_C_SIGNAL        = 0x05,
    TAG_C_RESUMED       = 0x06,
    TAG_C_EDITOR_RESULT = 0x07,
    TAG_C_DETACH        = 0x08
};

enum {
    TAG_H_AUTH_OK       = 0x81,
    TAG_H_READY         = 0x82,
    TAG_H_OUTPUT        = 0x83,
    TAG_H_RAW_MODE      = 0x84,
    TAG_H_SUSPEND       = 0x85,
    TAG_H_OPEN_EDITOR   = 0x86,
    TAG_H_DETACHED      = 0x87,
    TAG_H_EXIT          = 0x88,
    TAG_H_ERROR         = 0x89,
    TAG_H_REDIRECT      = 0x8a,
    TAG_H_REEXEC        = 0x8b
};

#define PATH_CAP        4096u
#define IO_CHUNK_CAP    16384u
#define IN_CHUNK_CAP    4096u
#define ATTACH_BUF_CAP  131072u
#define EDITOR_CMD_CAP  1024u
#define EDITOR_ARGV_MAX 64u
#define EXEC_ARGV_MAX   512u

/* Static working buffers (zero malloc; demand-paged BSS keeps per-window RSS tiny). */
static uint8_t g_io_buf[IO_CHUNK_CAP];
static uint8_t g_in_buf[IN_CHUNK_CAP];
static uint8_t g_attach_buf[ATTACH_BUF_CAP];
static char g_editor_cmd[EDITOR_CMD_CAP];
static char g_editor_cwd[PATH_CAP];
static char g_editor_tok_storage[EDITOR_CMD_CAP * 2u];
static char *g_editor_argv[EDITOR_ARGV_MAX];
static char *g_exec_argv[EXEC_ARGV_MAX];

/* Terminal and signal state. */
static int g_sig_pipe[2] = {-1, -1};
static bool g_stdin_is_tty = false;
static bool g_have_orig_termios = false;
static bool g_in_raw_mode = false;
static bool g_stdin_active = false;
static struct termios g_orig_termios;

/* ============================================================================
 * Bounded byte buffer and integer encoding helpers
 * ========================================================================== */

static void put_u16be(uint8_t *dst, uint16_t v) {
    dst[0] = (uint8_t)((v >> 8) & 0xffu);
    dst[1] = (uint8_t)(v & 0xffu);
}

static void put_u32be(uint8_t *dst, uint32_t v) {
    dst[0] = (uint8_t)((v >> 24) & 0xffu);
    dst[1] = (uint8_t)((v >> 16) & 0xffu);
    dst[2] = (uint8_t)((v >> 8) & 0xffu);
    dst[3] = (uint8_t)(v & 0xffu);
}

static uint16_t get_u16be(const uint8_t *src) {
    return (uint16_t)(((uint16_t)src[0] << 8) | (uint16_t)src[1]);
}

static uint32_t get_u32be(const uint8_t *src) {
    return ((uint32_t)src[0] << 24) |
           ((uint32_t)src[1] << 16) |
           ((uint32_t)src[2] << 8) |
           ((uint32_t)src[3]);
}

static bool buf_append_bytes(uint8_t *buf, size_t cap, size_t *pos, const void *src, size_t len) {
    if (len > cap || *pos > cap - len) return false;
    if (len > 0) memcpy(buf + *pos, src, len);
    *pos += len;
    return true;
}

static bool buf_append_u8(uint8_t *buf, size_t cap, size_t *pos, uint8_t v) {
    return buf_append_bytes(buf, cap, pos, &v, 1u);
}

static bool buf_append_u16be(uint8_t *buf, size_t cap, size_t *pos, uint16_t v) {
    uint8_t tmp[2];
    put_u16be(tmp, v);
    return buf_append_bytes(buf, cap, pos, tmp, 2u);
}

static bool buf_append_u32be(uint8_t *buf, size_t cap, size_t *pos, uint32_t v) {
    uint8_t tmp[4];
    put_u32be(tmp, v);
    return buf_append_bytes(buf, cap, pos, tmp, 4u);
}

static bool buf_append_u16_str(uint8_t *buf, size_t cap, size_t *pos, const char *s) {
    size_t len = s ? strlen(s) : 0u;
    if (len > 0xffffu) len = 0xffffu;
    if (!buf_append_u16be(buf, cap, pos, (uint16_t)len)) return false;
    return buf_append_bytes(buf, cap, pos, s ? s : "", len);
}

static bool buf_append_u32_str(uint8_t *buf, size_t cap, size_t *pos, const char *s) {
    size_t len = s ? strlen(s) : 0u;
    if (len > UINT32_MAX) return false;
    if (!buf_append_u32be(buf, cap, pos, (uint32_t)len)) return false;
    return buf_append_bytes(buf, cap, pos, s ? s : "", len);
}

static bool str_copy_checked(char *dst, size_t cap, const char *src) {
    if (cap == 0u) return false;
    size_t len = src ? strlen(src) : 0u;
    if (len >= cap) return false;
    if (len > 0u) memcpy(dst, src, len);
    dst[len] = '\0';
    return true;
}

static bool str_eq_ci(const char *a, const char *b) {
    if (!a || !b) return false;
    while (*a && *b) {
        if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
        a++;
        b++;
    }
    return *a == '\0' && *b == '\0';
}

/* ============================================================================
 * FIPS 180-4 SHA-256 (self-contained, zero allocation)
 * ========================================================================== */

static const uint32_t SHA256_K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static uint32_t rotr32(uint32_t x, uint32_t n) {
    return (x >> n) | (x << (32u - n));
}

typedef struct {
    uint32_t state[8];
    uint64_t bitlen;
    uint8_t block[64];
    size_t block_len;
} Sha256Ctx;

static void sha256_transform(Sha256Ctx *ctx, const uint8_t block[64]) {
    uint32_t w[64];
    for (size_t i = 0; i < 16u; i++) {
        w[i] = get_u32be(block + i * 4u);
    }
    for (size_t i = 16; i < 64u; i++) {
        uint32_t s0 = rotr32(w[i - 15u], 7u) ^ rotr32(w[i - 15u], 18u) ^ (w[i - 15u] >> 3u);
        uint32_t s1 = rotr32(w[i - 2u], 17u) ^ rotr32(w[i - 2u], 19u) ^ (w[i - 2u] >> 10u);
        w[i] = w[i - 16u] + s0 + w[i - 7u] + s1;
    }
    uint32_t a = ctx->state[0], b = ctx->state[1], c = ctx->state[2], d = ctx->state[3];
    uint32_t e = ctx->state[4], f = ctx->state[5], g = ctx->state[6], h = ctx->state[7];
    for (size_t i = 0; i < 64u; i++) {
        uint32_t S1 = rotr32(e, 6u) ^ rotr32(e, 11u) ^ rotr32(e, 25u);
        uint32_t ch = (e & f) ^ ((~e) & g);
        uint32_t temp1 = h + S1 + ch + SHA256_K[i] + w[i];
        uint32_t S0 = rotr32(a, 2u) ^ rotr32(a, 13u) ^ rotr32(a, 22u);
        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        uint32_t temp2 = S0 + maj;
        h = g; g = f; f = e; e = d + temp1;
        d = c; c = b; b = a; a = temp1 + temp2;
    }
    ctx->state[0] += a; ctx->state[1] += b; ctx->state[2] += c; ctx->state[3] += d;
    ctx->state[4] += e; ctx->state[5] += f; ctx->state[6] += g; ctx->state[7] += h;
}

static void sha256_hex_prefix(const uint8_t *data, size_t len, char *out_hex, size_t hex_chars) {
    Sha256Ctx ctx;
    ctx.state[0] = 0x6a09e667u; ctx.state[1] = 0xbb67ae85u;
    ctx.state[2] = 0x3c6ef372u; ctx.state[3] = 0xa54ff53au;
    ctx.state[4] = 0x510e527fu; ctx.state[5] = 0x9b05688cu;
    ctx.state[6] = 0x1f83d9abu; ctx.state[7] = 0x5be0cd19u;
    ctx.bitlen = (uint64_t)len * 8u;
    ctx.block_len = 0u;

    size_t i = 0u;
    while (i < len) {
        size_t take = 64u - ctx.block_len;
        if (take > len - i) take = len - i;
        memcpy(ctx.block + ctx.block_len, data + i, take);
        ctx.block_len += take;
        i += take;
        if (ctx.block_len == 64u) {
            sha256_transform(&ctx, ctx.block);
            ctx.block_len = 0u;
        }
    }

    ctx.block[ctx.block_len++] = 0x80u;
    if (ctx.block_len > 56u) {
        memset(ctx.block + ctx.block_len, 0, 64u - ctx.block_len);
        sha256_transform(&ctx, ctx.block);
        ctx.block_len = 0u;
    }
    memset(ctx.block + ctx.block_len, 0, 56u - ctx.block_len);
    for (int j = 0; j < 8; j++) {
        ctx.block[56 + j] = (uint8_t)((ctx.bitlen >> (56 - j * 8)) & 0xffu);
    }
    sha256_transform(&ctx, ctx.block);

    static const char HEX[] = "0123456789abcdef";
    uint8_t digest[32];
    for (size_t j = 0; j < 8u; j++) {
        put_u32be(digest + j * 4u, ctx.state[j]);
    }
    size_t n = hex_chars > 64u ? 64u : hex_chars;
    for (size_t j = 0; j < n; j++) {
        uint8_t byte = digest[j / 2u];
        out_hex[j] = (j % 2u == 0u) ? HEX[(byte >> 4) & 0x0fu] : HEX[byte & 0x0fu];
    }
    out_hex[n] = '\0';
}

/* ============================================================================
 * Reliable POSIX I/O helpers
 * ========================================================================== */

static bool write_all(int fd, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    size_t written = 0u;
    while (written < len) {
        ssize_t n = write(fd, p + written, len - written);
        if (n > 0) {
            written += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd pfd;
            pfd.fd = fd;
            pfd.events = POLLOUT;
            pfd.revents = 0;
            (void)poll(&pfd, 1, 100);
            continue;
        }
        return false;
    }
    return true;
}

static bool read_exact(int fd, void *dst, size_t len) {
    uint8_t *p = (uint8_t *)dst;
    size_t got = 0u;
    while (got < len) {
        ssize_t n = read(fd, p + got, len - got);
        if (n > 0) {
            got += (size_t)n;
            continue;
        }
        if (n == 0) return false;
        if (errno == EINTR) continue;
        return false;
    }
    return true;
}

static bool discard_exact(int fd, size_t len) {
    size_t rem = len;
    while (rem > 0u) {
        size_t chunk = rem > IO_CHUNK_CAP ? IO_CHUNK_CAP : rem;
        if (!read_exact(fd, g_io_buf, chunk)) return false;
        rem -= chunk;
    }
    return true;
}

static bool stream_fd_to_fd_track_last(int src_fd, int dst_fd, size_t len, uint8_t *last_byte) {
    size_t rem = len;
    while (rem > 0u) {
        size_t chunk = rem > IO_CHUNK_CAP ? IO_CHUNK_CAP : rem;
        if (!read_exact(src_fd, g_io_buf, chunk)) return false;
        if (last_byte && chunk > 0u) *last_byte = g_io_buf[chunk - 1u];
        if (!write_all(dst_fd, g_io_buf, chunk)) return false;
        rem -= chunk;
    }
    return true;
}

static bool stream_fd_to_fd(int src_fd, int dst_fd, size_t len) {
    return stream_fd_to_fd_track_last(src_fd, dst_fd, len, NULL);
}

static bool send_frame_hdr(int sock_fd, uint8_t tag, uint32_t payload_len) {
    uint8_t hdr[5];
    hdr[0] = tag;
    put_u32be(hdr + 1, payload_len);
    return write_all(sock_fd, hdr, sizeof(hdr));
}

static bool send_frame(int sock_fd, uint8_t tag, const void *payload, uint32_t payload_len) {
    if (!send_frame_hdr(sock_fd, tag, payload_len)) return false;
    if (payload_len == 0u) return true;
    return write_all(sock_fd, payload, payload_len);
}

static uint64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0u;
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000L);
}

static void sleep_ms(int ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    while (nanosleep(&ts, &ts) == -1 && errno == EINTR) {}
}

/* ============================================================================
 * Terminal raw mode and signal self-pipe
 * ========================================================================== */

static void get_terminal_size(uint16_t *cols, uint16_t *rows) {
    uint16_t c = 80u;
    uint16_t r = 24u;
    struct winsize ws;
    if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &ws) == 0 && ws.ws_col > 0 && ws.ws_row > 0) {
        c = ws.ws_col;
        r = ws.ws_row;
    } else if (ioctl(STDIN_FILENO, TIOCGWINSZ, &ws) == 0 && ws.ws_col > 0 && ws.ws_row > 0) {
        c = ws.ws_col;
        r = ws.ws_row;
    } else {
        const char *env_c = getenv("COLUMNS");
        const char *env_r = getenv("LINES");
        if (env_c) {
            long v = strtol(env_c, NULL, 10);
            if (v > 0 && v <= 65535) c = (uint16_t)v;
        }
        if (env_r) {
            long v = strtol(env_r, NULL, 10);
            if (v > 0 && v <= 65535) r = (uint16_t)v;
        }
    }
    *cols = c;
    *rows = r;
}

static void set_local_raw_mode(bool enabled) {
    if (enabled == g_in_raw_mode) return;
    g_in_raw_mode = enabled;
    g_stdin_active = enabled;
    if (!g_stdin_is_tty) return;
    if (enabled) {
        if (!g_have_orig_termios) {
            if (tcgetattr(STDIN_FILENO, &g_orig_termios) == 0) {
                g_have_orig_termios = true;
            }
        }
        if (g_have_orig_termios) {
            /* Match libuv UV_TTY_MODE_RAW (keeps OPOST|ONLCR intact). */
            struct termios raw = g_orig_termios;
            raw.c_iflag &= (tcflag_t)~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
            raw.c_oflag |= (tcflag_t)(ONLCR);
            raw.c_cflag |= (tcflag_t)(CS8);
            raw.c_lflag &= (tcflag_t)~(ECHO | ICANON | IEXTEN | ISIG);
            raw.c_cc[VMIN] = 1;
            raw.c_cc[VTIME] = 0;
            (void)tcsetattr(STDIN_FILENO, TCSANOW, &raw);
        }
    } else if (g_have_orig_termios) {
        (void)tcsetattr(STDIN_FILENO, TCSANOW, &g_orig_termios);
    }
}

static void restore_terminal_atexit(void) {
    if (g_in_raw_mode && g_have_orig_termios && g_stdin_is_tty) {
        (void)tcsetattr(STDIN_FILENO, TCSANOW, &g_orig_termios);
        g_in_raw_mode = false;
    }
}

static void on_signal(int sig) {
    int saved_errno = errno;
    char ch = 0;
    if (sig == SIGWINCH) ch = 'W';
    else if (sig == SIGTERM) ch = 'T';
    else if (sig == SIGHUP) ch = 'H';
    else if (sig == SIGCONT) ch = 'C';
    if (ch != 0 && g_sig_pipe[1] >= 0) {
        ssize_t ignored = write(g_sig_pipe[1], &ch, 1u);
        (void)ignored;
    }
    errno = saved_errno;
}

static bool setup_signals(void) {
    if (pipe(g_sig_pipe) != 0) return false;
    for (int i = 0; i < 2; i++) {
        int fl = fcntl(g_sig_pipe[i], F_GETFL, 0);
        if (fl >= 0) (void)fcntl(g_sig_pipe[i], F_SETFL, fl | O_NONBLOCK);
        int fdfl = fcntl(g_sig_pipe[i], F_GETFD, 0);
        if (fdfl >= 0) (void)fcntl(g_sig_pipe[i], F_SETFD, fdfl | FD_CLOEXEC);
    }
    signal(SIGPIPE, SIG_IGN);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESTART;
    (void)sigaction(SIGWINCH, &sa, NULL);
    (void)sigaction(SIGTERM, &sa, NULL);
    (void)sigaction(SIGHUP, &sa, NULL);
    (void)sigaction(SIGCONT, &sa, NULL);
    return true;
}

/* ============================================================================
 * Path resolution (matches Node.js path.resolve + os.homedir + os.tmpdir)
 * ========================================================================== */

static bool expand_home(const char *input, char *out, size_t cap) {
    if (!input || !input[0]) return str_copy_checked(out, cap, "");
    if (input[0] == '~' && (input[1] == '\0' || input[1] == '/')) {
        const char *home = getenv("HOME");
        if (!home || !home[0]) home = "/";
        if (input[1] == '\0') return str_copy_checked(out, cap, home);
        size_t hlen = strlen(home);
        while (hlen > 1u && home[hlen - 1u] == '/') hlen--;
        int n = snprintf(out, cap, "%.*s/%s", (int)hlen, home, input + 2);
        return n >= 0 && (size_t)n < cap;
    }
    return str_copy_checked(out, cap, input);
}

static bool path_resolve_posix(const char *input, char *out, size_t cap) {
    char expanded[PATH_CAP];
    char combined[PATH_CAP];
    if (!expand_home(input, expanded, sizeof(expanded))) return false;
    if (expanded[0] == '/') {
        if (!str_copy_checked(combined, sizeof(combined), expanded)) return false;
    } else {
        char cwd[PATH_CAP];
        if (!getcwd(cwd, sizeof(cwd))) return false;
        int n = snprintf(combined, sizeof(combined), "%s/%s", cwd, expanded);
        if (n < 0 || (size_t)n >= sizeof(combined)) return false;
    }

    /* Lexical normalization matching Node's path.resolve(). */
    size_t seg_starts[256];
    size_t seg_lens[256];
    size_t depth = 0u;
    const char *p = combined;
    while (*p) {
        while (*p == '/') p++;
        if (!*p) break;
        const char *start = p;
        while (*p && *p != '/') p++;
        size_t slen = (size_t)(p - start);
        if (slen == 1u && start[0] == '.') continue;
        if (slen == 2u && start[0] == '.' && start[1] == '.') {
            if (depth > 0u) depth--;
            continue;
        }
        if (depth >= 256u) return false;
        seg_starts[depth] = (size_t)(start - combined);
        seg_lens[depth] = slen;
        depth++;
    }

    if (depth == 0u) return str_copy_checked(out, cap, "/");
    size_t pos = 0u;
    for (size_t i = 0u; i < depth; i++) {
        if (pos + 1u + seg_lens[i] >= cap) return false;
        out[pos++] = '/';
        memcpy(out + pos, combined + seg_starts[i], seg_lens[i]);
        pos += seg_lens[i];
    }
    out[pos] = '\0';
    return true;
}

static bool get_tmpdir_clean(char *out, size_t cap) {
    const char *tmp = getenv("TMPDIR");
    if (!tmp || !tmp[0]) tmp = "/tmp";
    if (!str_copy_checked(out, cap, tmp)) return false;
    size_t len = strlen(out);
    while (len > 1u && out[len - 1u] == '/') {
        out[--len] = '\0';
    }
    return true;
}

/* ============================================================================
 * CLI routing and Node fallback (execvp replaces current PID)
 * ========================================================================== */

static bool is_passthrough_first_arg(const char *arg) {
    if (!arg) return false;
    static const char *const COMMANDS[] = {
        "-v", "--version", "-h", "--help", "help",
        "mesh", "decisions", "daemon", "attach",
        "auth", "config", "install", "remove", "update", "list", "mcp"
    };
    for (size_t i = 0u; i < sizeof(COMMANDS) / sizeof(COMMANDS[0]); i++) {
        if (strcmp(arg, COMMANDS[i]) == 0) return true;
    }
    return false;
}

static bool has_flag_prefix(const char *arg, const char *flag) {
    size_t flen = strlen(flag);
    if (strcmp(arg, flag) == 0) return true;
    return strncmp(arg, flag, flen) == 0 && arg[flen] == '=';
}

static bool should_use_node_fallback(int argc, char **argv) {
    const char *shared_env = getenv("PI_FABRIC_SHARED_HOST");
    if (shared_env && (strcmp(shared_env, "0") == 0 || str_eq_ci(shared_env, "false"))) {
        return true;
    }
    const char *allow_non_tty = getenv("PI_FABRIC_NATIVE_ALLOW_NON_TTY");
    bool allow_non_tty_flag = allow_non_tty && strcmp(allow_non_tty, "1") == 0;
    if (!allow_non_tty_flag && (!isatty(STDIN_FILENO) || !isatty(STDOUT_FILENO))) {
        return true;
    }
    if (argc >= 2 && is_passthrough_first_arg(argv[1])) {
        return true;
    }
    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        if (strcmp(arg, "--") == 0) break;
        if (has_flag_prefix(arg, "--isolated") ||
            has_flag_prefix(arg, "--thin-tui") ||
            has_flag_prefix(arg, "--compat-pi") ||
            has_flag_prefix(arg, "--list-models") ||
            has_flag_prefix(arg, "--export") ||
            has_flag_prefix(arg, "-p") ||
            has_flag_prefix(arg, "--print") ||
            has_flag_prefix(arg, "--mode")) {
            return true;
        }
    }
    return false;
}

static const char *resolve_node_bin(void) {
    const char *env_node = getenv("PI_FABRIC_NODE");
    if (env_node && env_node[0]) return env_node;
    return "node";
}

static void exec_node_fallback(const char *dist_dir, int argc, char **argv) {
    static char cli_index_path[PATH_CAP];
    int n = snprintf(cli_index_path, sizeof(cli_index_path), "%s/cli/index.js", dist_dir);
    if (n < 0 || (size_t)n >= sizeof(cli_index_path)) {
        _exit(127);
    }
    const char *node_bin = resolve_node_bin();
    size_t out_i = 0u;
    g_exec_argv[out_i++] = (char *)node_bin;
    g_exec_argv[out_i++] = cli_index_path;
    for (int i = 1; i < argc && out_i + 1u < EXEC_ARGV_MAX; i++) {
        g_exec_argv[out_i++] = argv[i];
    }
    g_exec_argv[out_i] = NULL;
    execvp(node_bin, g_exec_argv);
    const char *msg = "pi-fabric: failed to execute node fallback\n";
    (void)write_all(STDERR_FILENO, msg, strlen(msg));
    _exit(127);
}

/* ============================================================================
 * Host owner.env discovery, shard selection, and daemon spawning
 * ========================================================================== */

typedef struct {
    int version;
    pid_t pid;
    int shard;
    int windows;
    int max_windows;
    char token[128];
    char socket_path[256];
} HostOwnerInfo;

static bool read_small_text_file(const char *path, char *buf, size_t cap) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    size_t total = 0u;
    while (total + 1u < cap) {
        ssize_t n = read(fd, buf + total, cap - 1u - total);
        if (n > 0) {
            total += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    close(fd);
    buf[total] = '\0';
    return total > 0u;
}

static bool read_live_owner_env(const char *shard_dir, HostOwnerInfo *out) {
    char owner_path[PATH_CAP];
    int n = snprintf(owner_path, sizeof(owner_path), "%s/owner.env", shard_dir);
    if (n < 0 || (size_t)n >= sizeof(owner_path)) return false;

    char content[2048];
    if (!read_small_text_file(owner_path, content, sizeof(content))) return false;

    memset(out, 0, sizeof(*out));
    out->max_windows = PFU2_DEFAULT_MAX_WINDOWS;

    char *p = content;
    while (*p) {
        char *nl = strchr(p, '\n');
        if (nl) *nl = '\0';
        char *eq = strchr(p, '=');
        if (eq) {
            *eq = '\0';
            const char *k = p;
            const char *v = eq + 1;
            if (strcmp(k, "v") == 0) out->version = (int)strtol(v, NULL, 10);
            else if (strcmp(k, "pid") == 0) out->pid = (pid_t)strtol(v, NULL, 10);
            else if (strcmp(k, "shard") == 0) out->shard = (int)strtol(v, NULL, 10);
            else if (strcmp(k, "windows") == 0) out->windows = (int)strtol(v, NULL, 10);
            else if (strcmp(k, "max_windows") == 0) out->max_windows = (int)strtol(v, NULL, 10);
            else if (strcmp(k, "token") == 0) (void)str_copy_checked(out->token, sizeof(out->token), v);
            else if (strcmp(k, "socket") == 0) (void)str_copy_checked(out->socket_path, sizeof(out->socket_path), v);
        }
        if (!nl) break;
        p = nl + 1;
    }

    if (out->version != 1 || out->pid <= 0 || !out->token[0] || !out->socket_path[0]) {
        return false;
    }
    if (kill(out->pid, 0) != 0 && errno != EPERM) {
        return false;
    }
    struct stat st;
    if (stat(out->socket_path, &st) != 0) {
        return false;
    }
    return true;
}

static int connect_unix_socket(const char *socket_path) {
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    if (strlen(socket_path) >= sizeof(addr.sun_path)) return -1;
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, socket_path, strlen(socket_path) + 1u);

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int fdfl = fcntl(fd, F_GETFD, 0);
    if (fdfl >= 0) (void)fcntl(fd, F_SETFD, fdfl | FD_CLOEXEC);

    while (connect(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) != 0) {
        if (errno == EINTR) continue;
        close(fd);
        return -1;
    }
    return fd;
}

static bool authenticate_binary_v2(int sock_fd, const char *token) {
    static const uint8_t MAGIC[PFU2_MAGIC_LEN] = {'P', 'F', 'U', '2'};
    size_t tok_len = strlen(token);
    if (tok_len > 256u) return false;
    uint8_t auth_payload[2 + 256];
    put_u16be(auth_payload, (uint16_t)PFU2_PROTO_VERSION);
    memcpy(auth_payload + 2, token, tok_len);

    if (!write_all(sock_fd, MAGIC, sizeof(MAGIC))) return false;
    if (!send_frame(sock_fd, TAG_C_AUTH, auth_payload, (uint32_t)(2u + tok_len))) return false;

    /* Wait up to 5s for AUTH_OK. */
    struct pollfd pfd;
    pfd.fd = sock_fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int pr = poll(&pfd, 1, 5000);
    if (pr <= 0) return false;

    uint8_t hdr[5];
    if (!read_exact(sock_fd, hdr, sizeof(hdr))) return false;
    uint8_t tag = hdr[0];
    uint32_t len = get_u32be(hdr + 1);
    if (len > PFU2_MAX_FRAME_BYTES) return false;
    if (tag != TAG_H_AUTH_OK || len != 4u) {
        (void)discard_exact(sock_fd, len);
        return false;
    }
    uint8_t pid_buf[4];
    return read_exact(sock_fd, pid_buf, sizeof(pid_buf));
}

static bool format_shard_dir(const char *base_runtime_dir, int shard_index, char *out, size_t cap) {
    if (shard_index <= 0) return str_copy_checked(out, cap, base_runtime_dir);
    int n = snprintf(out, cap, "%s-s%d", base_runtime_dir, shard_index);
    return n >= 0 && (size_t)n < cap;
}

static int parse_window_shard_index(const char *window_id) {
    if (!window_id || window_id[0] != 's' || !isdigit((unsigned char)window_id[1])) return -1;
    char *end = NULL;
    long v = strtol(window_id + 1, &end, 10);
    if (!end || *end != '-' || v < 0 || v >= PFU2_MAX_SHARDS_CAP) return -1;
    return (int)v;
}

static int parse_env_int(const char *name, int fallback, int min_v, int max_v) {
    const char *s = getenv(name);
    if (!s || !s[0]) return fallback;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (end == s || v < min_v) return fallback;
    if (v > max_v) return max_v;
    return (int)v;
}

static int try_connect_existing_shard(const char *shard_dir) {
    HostOwnerInfo owner;
    if (!read_live_owner_env(shard_dir, &owner)) return -1;
    int fd = connect_unix_socket(owner.socket_path);
    if (fd < 0) return -1;
    if (!authenticate_binary_v2(fd, owner.token)) {
        close(fd);
        return -1;
    }
    return fd;
}

static int ensure_connected_shard(
    const char *dist_dir,
    const char *agent_dir,
    const char *base_runtime_dir,
    const char *build_hash,
    int shard_index,
    int max_shards,
    int max_windows
) {
    char shard_dir[PATH_CAP];
    if (!format_shard_dir(base_runtime_dir, shard_index, shard_dir, sizeof(shard_dir))) return -1;

    int existing = try_connect_existing_shard(shard_dir);
    if (existing >= 0) return existing;

    (void)mkdir(shard_dir, 0700);
    char lock_path[PATH_CAP];
    char log_path[PATH_CAP];
    char bootstrap_path[PATH_CAP];
    if (snprintf(lock_path, sizeof(lock_path), "%s/start.lock", shard_dir) >= (int)sizeof(lock_path)) return -1;
    if (snprintf(log_path, sizeof(log_path), "%s/host.log", shard_dir) >= (int)sizeof(log_path)) return -1;
    if (snprintf(bootstrap_path, sizeof(bootstrap_path), "%s/cli/host/bootstrap.js", dist_dir) >= (int)sizeof(bootstrap_path)) return -1;

    uint64_t deadline = monotonic_ms() + (uint64_t)PFU2_STARTUP_TIMEOUT_MS;
    bool launched = false;
    bool child_exited = false;
    pid_t child_pid = -1;

    while (monotonic_ms() < deadline) {
        int fd = try_connect_existing_shard(shard_dir);
        if (fd >= 0) return fd;
        if (child_exited) break;

        if (!launched) {
            /* Reap stale lock older than 15s. */
            struct stat lst;
            if (stat(lock_path, &lst) == 0) {
                time_t now = time(NULL);
                if (now > lst.st_mtime && (now - lst.st_mtime) > PFU2_LOCK_STALE_SEC) {
                    (void)unlink(lock_path);
                }
            }
            int lfd = open(lock_path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
            if (lfd >= 0) {
                char lock_msg[128];
                int ln = snprintf(lock_msg, sizeof(lock_msg), "pid=%ld\n", (long)getpid());
                if (ln > 0) (void)write_all(lfd, lock_msg, (size_t)ln);
                close(lfd);

                /* Recheck after acquiring lock. */
                int recheck = try_connect_existing_shard(shard_dir);
                if (recheck >= 0) {
                    (void)unlink(lock_path);
                    return recheck;
                }

                int log_fd = open(log_path, O_CREAT | O_APPEND | O_WRONLY | O_CLOEXEC, 0600);
                pid_t pid = fork();
                if (pid == 0) {
                    (void)setsid();
                    int devnull = open("/dev/null", O_RDONLY);
                    if (devnull >= 0) {
                        (void)dup2(devnull, STDIN_FILENO);
                        if (devnull > 2) close(devnull);
                    }
                    if (log_fd >= 0) {
                        (void)dup2(log_fd, STDOUT_FILENO);
                        (void)dup2(log_fd, STDERR_FILENO);
                        if (log_fd > 2) close(log_fd);
                    }
                    (void)setenv("FORCE_COLOR", "3", 1);

                    char shard_str[16];
                    char max_shards_str[16];
                    char max_win_str[16];
                    (void)snprintf(shard_str, sizeof(shard_str), "%d", shard_index);
                    (void)snprintf(max_shards_str, sizeof(max_shards_str), "%d", max_shards);
                    (void)snprintf(max_win_str, sizeof(max_win_str), "%d", max_windows);

                    const char *node_bin = resolve_node_bin();
                    char *spawn_argv[16];
                    size_t idx = 0u;
                    spawn_argv[idx++] = (char *)node_bin;
                    spawn_argv[idx++] = bootstrap_path;
                    spawn_argv[idx++] = "--agent-dir";
                    spawn_argv[idx++] = (char *)agent_dir;
                    spawn_argv[idx++] = "--runtime-dir";
                    spawn_argv[idx++] = (char *)base_runtime_dir;
                    spawn_argv[idx++] = "--build-hash";
                    spawn_argv[idx++] = (char *)build_hash;
                    spawn_argv[idx++] = "--shard-index";
                    spawn_argv[idx++] = shard_str;
                    spawn_argv[idx++] = "--max-shards";
                    spawn_argv[idx++] = max_shards_str;
                    spawn_argv[idx++] = "--max-windows";
                    spawn_argv[idx++] = max_win_str;
                    spawn_argv[idx] = NULL;

                    execvp(node_bin, spawn_argv);
                    _exit(127);
                }
                if (log_fd >= 0) close(log_fd);
                if (pid < 0) {
                    (void)unlink(lock_path);
                    return -1;
                }
                launched = true;
                child_pid = pid;

                /* Hold start.lock until spawned daemon becomes ready or exits. */
                while (monotonic_ms() < deadline) {
                    int ready_fd = try_connect_existing_shard(shard_dir);
                    if (ready_fd >= 0) {
                        (void)unlink(lock_path);
                        return ready_fd;
                    }
                    int status = 0;
                    pid_t w = waitpid(child_pid, &status, WNOHANG);
                    if (w == child_pid) {
                        child_exited = true;
                        break;
                    }
                    sleep_ms(30);
                }
                (void)unlink(lock_path);
            }
        }
        sleep_ms(30);
    }

    return try_connect_existing_shard(shard_dir);
}

static int select_initial_shard(const char *base_runtime_dir, int max_shards, int max_windows) {
    char shard_dir[PATH_CAP];
    for (int i = 0; i < max_shards; i++) {
        if (!format_shard_dir(base_runtime_dir, i, shard_dir, sizeof(shard_dir))) return 0;
        HostOwnerInfo owner;
        if (!read_live_owner_env(shard_dir, &owner)) {
            return i;
        }
        int cap = owner.max_windows > 0 ? owner.max_windows : max_windows;
        if (owner.windows < cap || i == max_shards - 1) {
            return i;
        }
    }
    return 0;
}

/* ============================================================================
 * External editor support (Ctrl+G) — zero malloc
 * ========================================================================== */

static size_t split_editor_command(const char *cmd) {
    size_t argc = 0u;
    size_t spos = 0u;
    size_t scap = sizeof(g_editor_tok_storage);
    size_t len = strlen(cmd);
    size_t i = 0u;
    char quote = 0;
    size_t tok_start = 0u;
    bool in_tok = false;

    for (i = 0u; i < len; i++) {
        char ch = cmd[i];
        if (quote) {
            if (ch == quote) {
                quote = 0;
            } else if (ch == '\\' && quote == '"' && i + 1u < len) {
                if (spos + 1u >= scap) break;
                g_editor_tok_storage[spos++] = cmd[++i];
            } else {
                if (spos + 1u >= scap) break;
                g_editor_tok_storage[spos++] = ch;
            }
            continue;
        }
        if (ch == '"' || ch == '\'') {
            if (!in_tok) {
                tok_start = spos;
                in_tok = true;
            }
            quote = ch;
        } else if (isspace((unsigned char)ch)) {
            if (in_tok) {
                if (spos < scap) g_editor_tok_storage[spos++] = '\0';
                if (argc + 2u < EDITOR_ARGV_MAX) {
                    g_editor_argv[argc++] = g_editor_tok_storage + tok_start;
                }
                in_tok = false;
            }
        } else if (ch == '\\' && i + 1u < len) {
            if (!in_tok) {
                tok_start = spos;
                in_tok = true;
            }
            if (spos + 1u >= scap) break;
            g_editor_tok_storage[spos++] = cmd[++i];
        } else {
            if (!in_tok) {
                tok_start = spos;
                in_tok = true;
            }
            if (spos + 1u >= scap) break;
            g_editor_tok_storage[spos++] = ch;
        }
    }
    if (in_tok) {
        if (spos < scap) g_editor_tok_storage[spos++] = '\0';
        if (argc + 2u < EDITOR_ARGV_MAX) {
            g_editor_argv[argc++] = g_editor_tok_storage + tok_start;
        }
    }
    return argc;
}

static bool send_editor_error_or_cancel(int sock_fd, uint32_t req_id, uint8_t status, const char *msg) {
    uint8_t head[5 + 4 + 256 + 1];
    size_t pos = 0u;
    size_t mlen = msg ? strlen(msg) : 0u;
    if (mlen > 256u) mlen = 256u;
    (void)buf_append_u32be(head, sizeof(head), &pos, req_id);
    (void)buf_append_u8(head, sizeof(head), &pos, status);
    (void)buf_append_u32be(head, sizeof(head), &pos, (uint32_t)mlen);
    if (mlen > 0u) (void)buf_append_bytes(head, sizeof(head), &pos, msg, mlen);
    (void)buf_append_u8(head, sizeof(head), &pos, 0u); /* hasContent = 0 */
    return send_frame(sock_fd, TAG_C_EDITOR_RESULT, head, (uint32_t)pos);
}

static bool handle_open_editor(int sock_fd, uint32_t frame_len) {
    set_local_raw_mode(false);

    if (frame_len < 10u) {
        (void)discard_exact(sock_fd, frame_len);
        return false;
    }
    uint8_t pre[6];
    if (!read_exact(sock_fd, pre, sizeof(pre))) return false;
    uint32_t req_id = get_u32be(pre);
    uint16_t cmd_len = get_u16be(pre + 4);
    size_t rem = (size_t)frame_len - 6u;
    if (cmd_len > rem) {
        (void)discard_exact(sock_fd, rem);
        return false;
    }

    size_t cmd_keep = cmd_len < EDITOR_CMD_CAP - 1u ? cmd_len : EDITOR_CMD_CAP - 1u;
    if (cmd_keep > 0u && !read_exact(sock_fd, g_editor_cmd, cmd_keep)) return false;
    g_editor_cmd[cmd_keep] = '\0';
    if (cmd_len > cmd_keep && !discard_exact(sock_fd, cmd_len - cmd_keep)) return false;
    rem -= cmd_len;

    if (rem < 4u) {
        (void)discard_exact(sock_fd, rem);
        return false;
    }
    uint8_t cwd_len_buf[4];
    if (!read_exact(sock_fd, cwd_len_buf, 4u)) return false;
    uint32_t cwd_len = get_u32be(cwd_len_buf);
    rem -= 4u;
    if (cwd_len > rem) {
        (void)discard_exact(sock_fd, rem);
        return false;
    }
    size_t cwd_keep = cwd_len < PATH_CAP - 1u ? cwd_len : PATH_CAP - 1u;
    if (cwd_keep > 0u && !read_exact(sock_fd, g_editor_cwd, cwd_keep)) return false;
    g_editor_cwd[cwd_keep] = '\0';
    if (cwd_len > cwd_keep && !discard_exact(sock_fd, cwd_len - cwd_keep)) return false;
    rem -= cwd_len;

    /* Determine effective editor command. */
    const char *eff_cmd = g_editor_cmd[0] ? g_editor_cmd : getenv("VISUAL");
    if (!eff_cmd || !eff_cmd[0]) eff_cmd = getenv("EDITOR");
    if (!eff_cmd || !eff_cmd[0]) {
        (void)discard_exact(sock_fd, rem);
        return send_editor_error_or_cancel(
            sock_fd, req_id, 2u,
            "No external editor configured ($VISUAL, $EDITOR, or settings.externalEditor)"
        );
    }

    size_t ed_argc = split_editor_command(eff_cmd);
    if (ed_argc == 0u) {
        (void)discard_exact(sock_fd, rem);
        return send_editor_error_or_cancel(sock_fd, req_id, 2u, "Invalid external editor command");
    }

    char tmpdir[PATH_CAP];
    char dir_tmpl[PATH_CAP];
    char file_path[PATH_CAP];
    if (!get_tmpdir_clean(tmpdir, sizeof(tmpdir)) ||
        snprintf(dir_tmpl, sizeof(dir_tmpl), "%s/pi-fabric-edit-XXXXXX", tmpdir) >= (int)sizeof(dir_tmpl)) {
        (void)discard_exact(sock_fd, rem);
        return send_editor_error_or_cancel(sock_fd, req_id, 2u, "Failed to resolve temp directory");
    }
    if (!mkdtemp(dir_tmpl)) {
        (void)discard_exact(sock_fd, rem);
        return send_editor_error_or_cancel(sock_fd, req_id, 2u, "Failed to create editor temp directory");
    }
    if (snprintf(file_path, sizeof(file_path), "%s/prompt.md", dir_tmpl) >= (int)sizeof(file_path)) {
        (void)rmdir(dir_tmpl);
        (void)discard_exact(sock_fd, rem);
        return send_editor_error_or_cancel(sock_fd, req_id, 2u, "Editor temp file path too long");
    }

    int tfd = open(file_path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (tfd < 0) {
        (void)rmdir(dir_tmpl);
        (void)discard_exact(sock_fd, rem);
        return send_editor_error_or_cancel(sock_fd, req_id, 2u, "Failed to create editor temp file");
    }
    bool write_ok = stream_fd_to_fd(sock_fd, tfd, rem);
    close(tfd);
    if (!write_ok) {
        (void)unlink(file_path);
        (void)rmdir(dir_tmpl);
        return false;
    }

    g_editor_argv[ed_argc++] = file_path;
    g_editor_argv[ed_argc] = NULL;

    pid_t pid = fork();
    if (pid < 0) {
        (void)unlink(file_path);
        (void)rmdir(dir_tmpl);
        return send_editor_error_or_cancel(sock_fd, req_id, 2u, "Failed to fork external editor");
    }
    if (pid == 0) {
        if (g_editor_cwd[0]) (void)chdir(g_editor_cwd);
        execvp(g_editor_argv[0], g_editor_argv);
        _exit(127);
    }

    int wstatus = 0;
    while (waitpid(pid, &wstatus, 0) < 0) {
        if (errno != EINTR) break;
    }

    if (!WIFEXITED(wstatus) || WEXITSTATUS(wstatus) != 0) {
        char msg[128];
        if (WIFEXITED(wstatus)) {
            (void)snprintf(msg, sizeof(msg), "External editor exited with status %d", WEXITSTATUS(wstatus));
        } else {
            (void)snprintf(msg, sizeof(msg), "External editor terminated by signal %d", WTERMSIG(wstatus));
        }
        (void)unlink(file_path);
        (void)rmdir(dir_tmpl);
        return send_editor_error_or_cancel(sock_fd, req_id, 1u, msg);
    }

    int rfd = open(file_path, O_RDONLY | O_CLOEXEC);
    struct stat st;
    if (rfd < 0 || fstat(rfd, &st) != 0 || st.st_size < 0 || (uint64_t)st.st_size > PFU2_MAX_FRAME_BYTES - 16u) {
        if (rfd >= 0) close(rfd);
        (void)unlink(file_path);
        (void)rmdir(dir_tmpl);
        return send_editor_error_or_cancel(sock_fd, req_id, 2u, "Failed to read edited prompt file");
    }

    uint32_t content_len = (uint32_t)st.st_size;
    uint8_t res_head[10];
    put_u32be(res_head, req_id);
    res_head[4] = 0u; /* status = complete */
    put_u32be(res_head + 5, 0u); /* msgLen = 0 */
    res_head[9] = 1u; /* hasContent = 1 */

    bool ok = send_frame_hdr(sock_fd, TAG_C_EDITOR_RESULT, (uint32_t)sizeof(res_head) + content_len) &&
              write_all(sock_fd, res_head, sizeof(res_head)) &&
              stream_fd_to_fd(rfd, sock_fd, content_len);
    close(rfd);
    (void)unlink(file_path);
    (void)rmdir(dir_tmpl);
    return ok;
}

/* ============================================================================
 * Attach packet builder and suspend handler
 * ========================================================================== */

/*
 * Per-window identity: the optional section at the end of the ATTACH frame
 * (BINARY_WINDOW_IDENTITY_VERSION in src/cli/host/protocol.ts). It carries the
 * terminal and multiplexer variables this terminal set, chosen by the same rules
 * as collectWindowIdentity() in src/cli/host/window-scope.ts: the built-in names
 * plus PI_FABRIC_WINDOW_ENV names and PREFIX* patterns, reserved PI_FABRIC_* and
 * PI_CODING_AGENT* names refused, control characters stripped, values over 4096
 * characters dropped. The host applies the same rules again to whatever arrives.
 * The argv list is left empty: the host builds [node, <dist>/cli/index.js, ...args].
 */
extern char **environ;

#define WINDOW_IDENTITY_VERSION     1u
#define WINDOW_ENV_NAME_MAX         128u
#define WINDOW_ENV_MIN_PATTERN      2u
#define WINDOW_ENV_MAX_NAMES        128u  /* built-in plus listed names the host accepts */
#define WINDOW_ENV_MAX_VALUES       256u
#define WINDOW_ENV_MAX_VALUE_UNITS  4096u /* UTF-16 code units, as the host counts */
#define WINDOW_ENV_VALUE_CAP        (WINDOW_ENV_MAX_VALUE_UNITS * 3u)
#define WINDOW_ENV_SPEC_CAP         (WINDOW_ENV_MAX_NAMES * (WINDOW_ENV_NAME_MAX + 2u))

static const char *const WINDOW_ENV_NAMES[] = {
    "TERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "COLORTERM", "TERM_SESSION_ID",
    "ITERM_SESSION_ID", "WINDOWID", "WT_SESSION", "TMUX", "TMUX_PANE", "STY", "WINDOW",
    "ZELLIJ", "ZELLIJ_SESSION_NAME", "ZELLIJ_PANE_ID", "WEZTERM_PANE", "WEZTERM_UNIX_SOCKET",
    "KITTY_WINDOW_ID", "KITTY_LISTEN_ON", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"
};
#define WINDOW_ENV_BUILTIN_COUNT (sizeof(WINDOW_ENV_NAMES) / sizeof(WINDOW_ENV_NAMES[0]))

static const char *const WINDOW_ENV_RESERVED[] = {"PI_FABRIC_", "PI_CODING_AGENT"};
#define WINDOW_ENV_RESERVED_COUNT (sizeof(WINDOW_ENV_RESERVED) / sizeof(WINDOW_ENV_RESERVED[0]))

static char g_window_env_spec[WINDOW_ENV_SPEC_CAP];
static const char *g_window_env_listed[WINDOW_ENV_MAX_NAMES];
static uint8_t g_window_env_value[WINDOW_ENV_VALUE_CAP];

static bool ascii_alpha(unsigned char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

static unsigned char ascii_tolower(unsigned char c) {
    return (c >= 'A' && c <= 'Z') ? (unsigned char)(c + ('a' - 'A')) : c;
}

/* ^[A-Za-z_][A-Za-z0-9_]{0,127}$ over name[0..len). */
static bool window_env_name_valid(const char *name, size_t len) {
    if (len == 0u || len > WINDOW_ENV_NAME_MAX) return false;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)name[i];
        if (!(ascii_alpha(c) || c == '_' || (i > 0u && c >= '0' && c <= '9'))) return false;
    }
    return true;
}

static bool window_env_name_reserved(const char *name, size_t len) {
    static const char proto[] = "__proto__";
    if (len == sizeof(proto) - 1u) {
        size_t i = 0;
        while (i < len && ascii_tolower((unsigned char)name[i]) == (unsigned char)proto[i]) i++;
        if (i == len) return true;
    }
    for (size_t i = 0; i < WINDOW_ENV_RESERVED_COUNT; i++) {
        size_t plen = strlen(WINDOW_ENV_RESERVED[i]);
        if (len >= plen && memcmp(name, WINDOW_ENV_RESERVED[i], plen) == 0) return true;
    }
    return false;
}

/* A PREFIX* pattern may not be short, reserved, or cover a reserved prefix wholesale (PI_*). */
static bool window_env_pattern_allowed(const char *prefix, size_t len) {
    if (len < WINDOW_ENV_MIN_PATTERN || !window_env_name_valid(prefix, len)) return false;
    if (window_env_name_reserved(prefix, len)) return false;
    for (size_t i = 0; i < WINDOW_ENV_RESERVED_COUNT; i++) {
        size_t plen = strlen(WINDOW_ENV_RESERVED[i]);
        if (len <= plen && memcmp(WINDOW_ENV_RESERVED[i], prefix, len) == 0) return false;
    }
    return true;
}

static bool is_window_env_separator(char c) {
    return c == ',' || c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
}

/* Split PI_FABRIC_WINDOW_ENV into accepted names and patterns; returns how many. */
static size_t parse_window_env_spec(void) {
    const char *raw = getenv("PI_FABRIC_WINDOW_ENV");
    if (!raw) return 0u;
    size_t raw_len = strlen(raw);
    bool truncated = false;
    if (raw_len >= WINDOW_ENV_SPEC_CAP) {
        raw_len = WINDOW_ENV_SPEC_CAP - 1u;
        truncated = true;
    }
    memcpy(g_window_env_spec, raw, raw_len);
    if (truncated) {
        /* Drop any trailing partial token so truncation never invents a shorter name. */
        while (raw_len > 0u && !is_window_env_separator(g_window_env_spec[raw_len - 1u])) {
            raw_len--;
        }
    }
    g_window_env_spec[raw_len] = '\0';

    size_t count = 0u;
    size_t i = 0u;
    while (i < raw_len && count < WINDOW_ENV_MAX_NAMES - WINDOW_ENV_BUILTIN_COUNT) {
        while (i < raw_len && is_window_env_separator(g_window_env_spec[i])) i++;
        size_t start = i;
        while (i < raw_len && !is_window_env_separator(g_window_env_spec[i])) i++;
        if (i == start) break;
        g_window_env_spec[i] = '\0';
        size_t len = i - start;
        const char *token = g_window_env_spec + start;
        bool accepted = token[len - 1u] == '*'
            ? window_env_pattern_allowed(token, len - 1u)
            : window_env_name_valid(token, len) && !window_env_name_reserved(token, len);
        if (accepted) g_window_env_listed[count++] = token;
        i++;
    }
    return count;
}

static bool window_env_name_is_builtin(const char *name, size_t len) {
    for (size_t i = 0; i < WINDOW_ENV_BUILTIN_COUNT; i++) {
        if (strlen(WINDOW_ENV_NAMES[i]) == len && memcmp(WINDOW_ENV_NAMES[i], name, len) == 0) return true;
    }
    return false;
}

static bool window_env_name_is_extra(const char *name, size_t len, size_t listed_count) {
    for (size_t i = 0; i < listed_count; i++) {
        const char *entry = g_window_env_listed[i];
        size_t entry_len = strlen(entry);
        if (entry[entry_len - 1u] == '*') {
            if (len >= entry_len - 1u && memcmp(entry, name, entry_len - 1u) == 0) return true;
        } else if (entry_len == len && memcmp(entry, name, len) == 0) {
            return true;
        }
    }
    return false;
}

/*
 * Copy value into g_window_env_value without C0 controls, DEL, or UTF-8 C1
 * controls (0xC2 0x80..0x9F). Returns false when the cleaned value exceeds 4096
 * UTF-16 code units: a cut socket path or pane id would address the wrong target.
 */
static bool sanitize_window_env_value(const char *value, size_t *out_len) {
    size_t n = 0u;
    size_t units = 0u;
    size_t expected_cont = 0u;
    for (size_t i = 0; value[i] != '\0'; i++) {
        unsigned char c = (unsigned char)value[i];
        if (c < 0x20u || c == 0x7fu) continue;
        if (c == 0xc2u) {
            size_t j = i + 1u;
            while (value[j] != '\0' && ((unsigned char)value[j] < 0x20u || (unsigned char)value[j] == 0x7fu)) {
                j++;
            }
            unsigned char next = (unsigned char)value[j];
            if (next >= 0x80u && next <= 0x9fu) {
                i = j;
                expected_cont = 0u;
                continue;
            }
        }
        if ((c & 0xc0u) == 0x80u) {
            if (expected_cont > 0u) {
                expected_cont--;
            } else {
                /* Orphan continuation byte decodes to U+FFFD (1 UTF-16 code unit). */
                units++;
            }
        } else {
            units++;
            if (c >= 0xf0u) {
                units++; /* outside the BMP: a surrogate pair */
                expected_cont = 3u;
            } else if (c >= 0xe0u) {
                expected_cont = 2u;
            } else if (c >= 0xc0u) {
                expected_cont = 1u;
            } else {
                expected_cont = 0u;
            }
        }
        if (units > WINDOW_ENV_MAX_VALUE_UNITS || n >= WINDOW_ENV_VALUE_CAP) return false;
        g_window_env_value[n++] = c;
    }
    *out_len = n;
    return true;
}

/*
 * Append the window-identity section after the fixed ATTACH fields. Built-in
 * terminal variables are appended first so large custom wildcards cannot crowd
 * them out. A variable that does not fit is left out (the window sees it unset);
 * if the section header itself does not fit, the frame ends without it.
 */
static void append_window_identity(size_t *pos) {
    size_t start = *pos;
    size_t listed_count = parse_window_env_spec();
    bool ok = buf_append_u8(g_attach_buf, ATTACH_BUF_CAP, pos, (uint8_t)WINDOW_IDENTITY_VERSION) &&
              buf_append_u16be(g_attach_buf, ATTACH_BUF_CAP, pos, (uint16_t)listed_count);
    for (size_t i = 0; ok && i < listed_count; i++) {
        ok = buf_append_u16_str(g_attach_buf, ATTACH_BUF_CAP, pos, g_window_env_listed[i]);
    }
    ok = ok && buf_append_u16be(g_attach_buf, ATTACH_BUF_CAP, pos, 0u); /* argv: built by the host */
    size_t env_count_pos = *pos;
    ok = ok && buf_append_u16be(g_attach_buf, ATTACH_BUF_CAP, pos, 0u);
    if (!ok) {
        *pos = start;
        return;
    }

    uint16_t env_count = 0u;
    for (int pass = 0; pass < 2; pass++) {
        for (char **entry = environ; entry && *entry && env_count < WINDOW_ENV_MAX_VALUES; entry++) {
            const char *eq = strchr(*entry, '=');
            if (!eq) continue;
            size_t name_len = (size_t)(eq - *entry);
            if (!window_env_name_valid(*entry, name_len) || window_env_name_reserved(*entry, name_len)) continue;
            bool is_builtin = window_env_name_is_builtin(*entry, name_len);
            if (pass == 0) {
                if (!is_builtin) continue;
            } else {
                if (is_builtin || !window_env_name_is_extra(*entry, name_len, listed_count)) continue;
            }
            size_t value_len = 0u;
            if (!sanitize_window_env_value(eq + 1, &value_len)) continue;
            size_t mark = *pos;
            bool fits = buf_append_u16be(g_attach_buf, ATTACH_BUF_CAP, pos, (uint16_t)name_len) &&
                        buf_append_bytes(g_attach_buf, ATTACH_BUF_CAP, pos, *entry, name_len) &&
                        buf_append_u32be(g_attach_buf, ATTACH_BUF_CAP, pos, (uint32_t)value_len) &&
                        buf_append_bytes(g_attach_buf, ATTACH_BUF_CAP, pos, g_window_env_value, value_len);
            if (!fits) {
                *pos = mark;
                continue;
            }
            env_count++;
        }
    }
    put_u16be(g_attach_buf + env_count_pos, env_count);
}

static bool send_attach_frame(
    int sock_fd,
    int argc,
    char **argv,
    const char *window_id,
    const char *resume_token
) {
    char cwd[PATH_CAP];
    if (!getcwd(cwd, sizeof(cwd))) {
        (void)str_copy_checked(cwd, sizeof(cwd), "/");
    }
    uint16_t cols = 80u, rows = 24u;
    get_terminal_size(&cols, &rows);

    const char *term = getenv("TERM");
    const char *term_program = getenv("TERM_PROGRAM");
    const char *color_term = getenv("COLORTERM");
    const char *ssh_conn = getenv("SSH_CONNECTION");
    const char *ssh_tty = getenv("SSH_TTY");
    const char *prog_status = getenv("PI_PROGRAM_STATUS");
    const char *esc_timeout_s = getenv("PI_TUI_ESC_TIMEOUT");

    uint8_t env_flags = 0u;
    if ((ssh_conn && ssh_conn[0]) || (ssh_tty && ssh_tty[0])) env_flags |= 1u;
#if defined(__APPLE__)
    if (term_program && strcmp(term_program, "Apple_Terminal") == 0) env_flags |= 2u;
#endif
    if (prog_status != NULL) env_flags |= 4u;

    uint32_t esc_timeout_ms = 0u;
    if (esc_timeout_s && esc_timeout_s[0]) {
        long v = strtol(esc_timeout_s, NULL, 10);
        if (v > 0 && v < 60000) esc_timeout_ms = (uint32_t)v;
    }

    size_t pos = 0u;
    uint16_t pass_argc = (argc > 1) ? (uint16_t)(argc - 1) : 0u;
    bool ok = buf_append_u16be(g_attach_buf, ATTACH_BUF_CAP, &pos, cols) &&
              buf_append_u16be(g_attach_buf, ATTACH_BUF_CAP, &pos, rows) &&
              buf_append_u32_str(g_attach_buf, ATTACH_BUF_CAP, &pos, cwd) &&
              buf_append_u16be(g_attach_buf, ATTACH_BUF_CAP, &pos, pass_argc);
    for (int i = 1; ok && i < argc; i++) {
        ok = buf_append_u32_str(g_attach_buf, ATTACH_BUF_CAP, &pos, argv[i]);
    }
    ok = ok &&
         buf_append_u16_str(g_attach_buf, ATTACH_BUF_CAP, &pos, window_id) &&
         buf_append_u16_str(g_attach_buf, ATTACH_BUF_CAP, &pos, resume_token) &&
         buf_append_u8(g_attach_buf, ATTACH_BUF_CAP, &pos, env_flags) &&
         buf_append_u32be(g_attach_buf, ATTACH_BUF_CAP, &pos, esc_timeout_ms) &&
         buf_append_u16_str(g_attach_buf, ATTACH_BUF_CAP, &pos, term) &&
         buf_append_u16_str(g_attach_buf, ATTACH_BUF_CAP, &pos, term_program) &&
         buf_append_u16_str(g_attach_buf, ATTACH_BUF_CAP, &pos, color_term) &&
         buf_append_u16_str(g_attach_buf, ATTACH_BUF_CAP, &pos, prog_status);

    if (!ok) return false;
    append_window_identity(&pos);
    return send_frame(sock_fd, TAG_C_ATTACH, g_attach_buf, (uint32_t)pos);
}

static bool send_dims_frame(int sock_fd, uint8_t tag) {
    uint16_t cols = 80u, rows = 24u;
    get_terminal_size(&cols, &rows);
    uint8_t payload[4];
    put_u16be(payload, cols);
    put_u16be(payload + 2, rows);
    return send_frame(sock_fd, tag, payload, sizeof(payload));
}

/* ============================================================================
 * Main interactive loop
 * ========================================================================== */

static bool read_u16_str_from_fd(int fd, char *dst, size_t cap, size_t *rem) {
    if (*rem < 2u) return false;
    uint8_t lb[2];
    if (!read_exact(fd, lb, 2u)) return false;
    uint16_t len = get_u16be(lb);
    *rem -= 2u;
    if (len > *rem) return false;
    size_t keep = len < cap - 1u ? len : cap - 1u;
    if (keep > 0u && !read_exact(fd, dst, keep)) return false;
    dst[keep] = '\0';
    if (len > keep && !discard_exact(fd, len - keep)) return false;
    *rem -= len;
    return true;
}

/*
 * A draining host handed this window back: payload is u32 cwd, u16 argc,
 * then u32-prefixed args. Restore the terminal and exec the installed
 * pi-fabric (PI_FABRIC_REEXEC_BIN overrides) so the session reopens on the
 * new build in this same pane. Strings are unpacked in place in
 * g_attach_buf (the attach frame is no longer needed at this point).
 */
static void write_shell_quoted(int fd, const char *s) {
    (void)write_all(fd, "'", 1u);
    for (const char *p = s; *p; p++) {
        if (*p == '\'') (void)write_all(fd, "'\\''", 4u);
        else (void)write_all(fd, p, 1u);
    }
    (void)write_all(fd, "'", 1u);
}

static int handle_reexec(int *sock_fd_ptr, uint32_t len) {
    int sock_fd = *sock_fd_ptr;
    set_local_raw_mode(false);
    const char *reset = "\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?25h";
    (void)write_all(STDOUT_FILENO, reset, strlen(reset));

    uint8_t *buf = g_attach_buf;
    if (len >= ATTACH_BUF_CAP) {
        (void)discard_exact(sock_fd, len);
        goto bad;
    }
    if (len > 0u && !read_exact(sock_fd, buf, len)) return 1;
    close(sock_fd);
    *sock_fd_ptr = -1;

    if (len < 6u) goto bad;
    uint32_t cwd_len = get_u32be(buf);
    if (cwd_len > len - 4u) goto bad;
    /* Shift each string onto its 4-byte prefix so its NUL never clobbers unread bytes. */
    memmove(buf, buf + 4u, cwd_len);
    buf[cwd_len] = '\0';
    char *cwd = (char *)buf;
    size_t off = 4u + cwd_len;
    if (len - off < 2u) goto bad;
    uint16_t count = get_u16be(buf + off);
    off += 2u;
    if ((size_t)count + 2u > EXEC_ARGV_MAX) goto bad;

    const char *bin = getenv("PI_FABRIC_REEXEC_BIN");
    if (!bin || !bin[0]) bin = "pi-fabric";
    g_exec_argv[0] = (char *)bin;
    for (uint16_t i = 0; i < count; i++) {
        if (len - off < 4u) goto bad;
        uint32_t alen = get_u32be(buf + off);
        if (alen > len - off - 4u) goto bad;
        memmove(buf + off, buf + off + 4u, alen);
        buf[off + alen] = '\0';
        g_exec_argv[i + 1u] = (char *)(buf + off);
        off += 4u + alen;
    }
    g_exec_argv[count + 1u] = NULL;

    if (cwd[0] && chdir(cwd) != 0) {
        /* Keep going: the session path in argv is absolute. */
    }
    /* Ignored dispositions survive exec; give the new process default ones. */
    signal(SIGINT, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    execvp(bin, g_exec_argv);
    {
        const char *msg = "pi-fabric: could not reopen the session on the new build. Resume with:\npi-fabric";
        (void)write_all(STDERR_FILENO, msg, strlen(msg));
        for (uint16_t i = 0; i < count; i++) {
            (void)write_all(STDERR_FILENO, " ", 1u);
            write_shell_quoted(STDERR_FILENO, g_exec_argv[i + 1u]);
        }
        (void)write_all(STDERR_FILENO, "\n", 1u);
    }
    return 1;

bad:
    {
        const char *err = "pi-fabric: malformed reexec frame from interactive host\n";
        (void)write_all(STDERR_FILENO, err, strlen(err));
    }
    return 1;
}

static int run_session_loop(
    int *sock_fd_ptr,
    const char *dist_dir,
    const char *agent_dir,
    const char *base_runtime_dir,
    const char *build_hash,
    int max_shards,
    int max_windows,
    int argc,
    char **argv,
    const char *window_id,
    const char *resume_token
) {
    int sock_fd = *sock_fd_ptr;
    int redirects = 0;
    bool suspended = false;

    for (;;) {
        struct pollfd pfds[3];
        pfds[0].fd = sock_fd;
        pfds[0].events = POLLIN;
        pfds[0].revents = 0;

        pfds[1].fd = g_sig_pipe[0];
        pfds[1].events = POLLIN;
        pfds[1].revents = 0;

        pfds[2].fd = (!suspended && g_stdin_active) ? STDIN_FILENO : -1;
        pfds[2].events = POLLIN;
        pfds[2].revents = 0;

        int pr = poll(pfds, 3, -1);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }

        /* 1. Handle signals from async-signal-safe self-pipe. */
        if (pfds[1].revents & POLLIN) {
            char sbuf[64];
            ssize_t sn = read(g_sig_pipe[0], sbuf, sizeof(sbuf));
            if (sn > 0) {
                bool saw_winch = false;
                for (ssize_t i = 0; i < sn; i++) {
                    if (sbuf[i] == 'W') saw_winch = true;
                    else if (sbuf[i] == 'T') {
                        uint8_t sig = 1u;
                        (void)send_frame(sock_fd, TAG_C_SIGNAL, &sig, 1u);
                    } else if (sbuf[i] == 'H') {
                        uint8_t sig = 2u;
                        (void)send_frame(sock_fd, TAG_C_SIGNAL, &sig, 1u);
                    } else if (sbuf[i] == 'C' && suspended) {
                        suspended = false;
                        signal(SIGINT, SIG_DFL);
                        (void)send_dims_frame(sock_fd, TAG_C_RESUMED);
                    }
                }
                if (saw_winch && !suspended) {
                    (void)send_dims_frame(sock_fd, TAG_C_RESIZE);
                }
            }
        }

        /* 2. Forward raw local stdin bytes straight to host socket. */
        if (pfds[2].fd >= 0 && (pfds[2].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t n = read(STDIN_FILENO, g_in_buf, sizeof(g_in_buf));
            if (n > 0) {
                if (!send_frame(sock_fd, TAG_C_INPUT, g_in_buf, (uint32_t)n)) break;
            } else if (n == 0 || errno != EINTR) {
                g_stdin_active = false;
            }
        }

        /* 3. Process incoming Binary v2 frames from host daemon. */
        if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            uint8_t hdr[5];
            if (!read_exact(sock_fd, hdr, sizeof(hdr))) {
                /* Host closed unexpectedly: restore terminal cleanly. */
                set_local_raw_mode(false);
                const char *reset = "\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?25h";
                (void)write_all(STDOUT_FILENO, reset, strlen(reset));
                return 0;
            }
            uint8_t tag = hdr[0];
            uint32_t len = get_u32be(hdr + 1);
            if (len > PFU2_MAX_FRAME_BYTES) {
                set_local_raw_mode(false);
                const char *err = "pi-fabric: oversized frame from interactive host\n";
                (void)write_all(STDERR_FILENO, err, strlen(err));
                return 1;
            }

            if (tag == TAG_H_OUTPUT) {
                if (!stream_fd_to_fd(sock_fd, STDOUT_FILENO, len)) break;
                continue;
            }
            if (tag == TAG_H_RAW_MODE) {
                uint8_t enabled = 0u;
                if (len != 1u || !read_exact(sock_fd, &enabled, 1u)) break;
                set_local_raw_mode(enabled != 0u);
                continue;
            }
            if (tag == TAG_H_READY) {
                if (!discard_exact(sock_fd, len)) break;
                continue;
            }
            if (tag == TAG_H_SUSPEND) {
                if (len > 0u && !discard_exact(sock_fd, len)) break;
                set_local_raw_mode(false);
                suspended = true;
                signal(SIGINT, SIG_IGN);
                if (kill(0, SIGTSTP) != 0) {
                    suspended = false;
                    signal(SIGINT, SIG_DFL);
                    (void)send_dims_frame(sock_fd, TAG_C_RESUMED);
                }
                continue;
            }
            if (tag == TAG_H_OPEN_EDITOR) {
                if (!handle_open_editor(sock_fd, len)) break;
                continue;
            }
            if (tag == TAG_H_REDIRECT) {
                if (len != 2u) {
                    (void)discard_exact(sock_fd, len);
                    return 1;
                }
                uint8_t sb[2];
                if (!read_exact(sock_fd, sb, 2u)) break;
                int next_shard = (int)get_u16be(sb);
                if (redirects >= max_shards || next_shard < 0 || next_shard >= max_shards) {
                    set_local_raw_mode(false);
                    const char *err = "pi-fabric: interactive host redirect limit exceeded\n";
                    (void)write_all(STDERR_FILENO, err, strlen(err));
                    return 1;
                }
                redirects++;
                close(sock_fd);
                *sock_fd_ptr = -1;
                sock_fd = ensure_connected_shard(
                    dist_dir, agent_dir, base_runtime_dir, build_hash,
                    next_shard, max_shards, max_windows
                );
                if (sock_fd < 0) return -2; /* Trigger fallback */
                *sock_fd_ptr = sock_fd;
                if (!send_attach_frame(sock_fd, argc, argv, window_id, resume_token)) return -2;
                continue;
            }
            if (tag == TAG_H_REEXEC) {
                return handle_reexec(sock_fd_ptr, len);
            }
            if (tag == TAG_H_DETACHED) {
                size_t rem = len;
                char win_id[128] = {0};
                char sess_id[128] = {0};
                (void)read_u16_str_from_fd(sock_fd, win_id, sizeof(win_id), &rem);
                (void)read_u16_str_from_fd(sock_fd, sess_id, sizeof(sess_id), &rem);
                if (rem > 0u) (void)discard_exact(sock_fd, rem);
                set_local_raw_mode(false);
                char banner[512];
                int bn = snprintf(
                    banner, sizeof(banner),
                    "\x1b[2mDetached interactive window %s (session %s). Reattach with:\x1b[0m\npi-fabric --attach-ui %s\n",
                    win_id, sess_id, win_id
                );
                if (bn > 0) (void)write_all(STDOUT_FILENO, banner, (size_t)bn < sizeof(banner) ? (size_t)bn : sizeof(banner) - 1u);
                return 0;
            }
            if (tag == TAG_H_EXIT) {
                set_local_raw_mode(false);
                if (len < 12u) {
                    (void)discard_exact(sock_fd, len);
                    return 1;
                }
                uint8_t eb[8];
                if (!read_exact(sock_fd, eb, sizeof(eb))) return 1;
                int32_t exit_code = (int32_t)get_u32be(eb);
                uint32_t stderr_len = get_u32be(eb + 4);
                size_t rem = (size_t)len - 8u;
                if (stderr_len > rem) {
                    (void)discard_exact(sock_fd, rem);
                    return exit_code;
                }
                if (stderr_len > 0u) {
                    uint8_t last = 0u;
                    if (!stream_fd_to_fd_track_last(sock_fd, STDERR_FILENO, stderr_len, &last)) return exit_code;
                    if (last != '\n') (void)write_all(STDERR_FILENO, "\n", 1u);
                    rem -= stderr_len;
                }
                if (rem >= 4u) {
                    uint8_t rlb[4];
                    if (read_exact(sock_fd, rlb, 4u)) {
                        uint32_t resume_len = get_u32be(rlb);
                        rem -= 4u;
                        if (resume_len > 0u && resume_len <= rem) {
                            const char *hdr_txt = "\x1b[2mTo resume this session:\x1b[0m\n";
                            (void)write_all(STDOUT_FILENO, hdr_txt, strlen(hdr_txt));
                            (void)stream_fd_to_fd(sock_fd, STDOUT_FILENO, resume_len);
                            (void)write_all(STDOUT_FILENO, "\n", 1u);
                            rem -= resume_len;
                        }
                    }
                }
                if (rem > 0u) (void)discard_exact(sock_fd, rem);
                return (int)exit_code;
            }
            if (tag == TAG_H_ERROR) {
                set_local_raw_mode(false);
                const char *prefix = "pi-fabric: ";
                (void)write_all(STDERR_FILENO, prefix, strlen(prefix));
                (void)stream_fd_to_fd(sock_fd, STDERR_FILENO, len);
                (void)write_all(STDERR_FILENO, "\n", 1u);
                return 1;
            }
            if (!discard_exact(sock_fd, len)) break;
        }
    }

    set_local_raw_mode(false);
    return 0;
}

/* ============================================================================
 * Entrypoint
 * ========================================================================== */

static bool resolve_dist_dir(const char *argv0, char *out, size_t cap) {
    const char *env_dist = getenv("PI_FABRIC_DIST_DIR");
    if (env_dist && env_dist[0]) {
        return path_resolve_posix(env_dist, out, cap);
    }
    /* Derive <dist> from <dist>/bin/pi-fabric-tty-... */
    char resolved[PATH_CAP];
    if (!realpath(argv0, resolved)) {
        if (!path_resolve_posix(argv0, resolved, sizeof(resolved))) return false;
    }
    char *slash = strrchr(resolved, '/');
    if (!slash) return false;
    *slash = '\0'; /* <dist>/bin */
    slash = strrchr(resolved, '/');
    if (!slash) return false;
    *slash = '\0'; /* <dist> */
    return str_copy_checked(out, cap, resolved);
}

static void set_proxy_process_name(int argc, char **argv) {
#if defined(__linux__)
    (void)prctl(PR_SET_NAME, "pi", 0, 0, 0);
#elif defined(__APPLE__)
    (void)pthread_setname_np("pi");
#endif
    if (argc > 0 && argv && argv[0]) {
        size_t len = strlen(argv[0]);
        if (len >= 2u) {
            argv[0][0] = 'p';
            argv[0][1] = 'i';
            memset(argv[0] + 2u, '\0', len - 2u);
        }
    }
}

int main(int argc, char **argv) {
    char dist_dir[PATH_CAP];
    if (!resolve_dist_dir(argc > 0 ? argv[0] : "", dist_dir, sizeof(dist_dir))) {
        return 1;
    }

    if (should_use_node_fallback(argc, argv)) {
        exec_node_fallback(dist_dir, argc, argv);
    }

    /* Read build-hash.txt written by scripts/build.mjs. */
    char hash_file[PATH_CAP];
    char build_hash[64];
    if (snprintf(hash_file, sizeof(hash_file), "%s/cli/host/build-hash.txt", dist_dir) >= (int)sizeof(hash_file) ||
        !read_small_text_file(hash_file, build_hash, sizeof(build_hash))) {
        exec_node_fallback(dist_dir, argc, argv);
    }
    size_t bh_len = strlen(build_hash);
    while (bh_len > 0u && isspace((unsigned char)build_hash[bh_len - 1u])) {
        build_hash[--bh_len] = '\0';
    }
    if (bh_len < 8u) {
        exec_node_fallback(dist_dir, argc, argv);
    }

    /* Extract --agent-dir and --attach-ui routing flags (before --). */
    const char *raw_agent_dir = NULL;
    const char *attach_window_id = NULL;
    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        if (strcmp(arg, "--") == 0) break;
        if (strcmp(arg, "--agent-dir") == 0 && i + 1 < argc) {
            raw_agent_dir = argv[++i];
        } else if (strncmp(arg, "--agent-dir=", 12u) == 0) {
            raw_agent_dir = arg + 12;
        } else if (strcmp(arg, "--attach-ui") == 0 && i + 1 < argc) {
            attach_window_id = argv[++i];
        } else if (strncmp(arg, "--attach-ui=", 12u) == 0) {
            attach_window_id = arg + 12;
        }
    }
    if (!raw_agent_dir) {
        const char *e = getenv("PI_CODING_AGENT_DIR");
        if (e && e[0]) raw_agent_dir = e;
    }
    if (!raw_agent_dir) {
        const char *e = getenv("PI_FABRIC_AGENT_DIR");
        if (e && e[0]) raw_agent_dir = e;
    }

    char default_agent_dir[PATH_CAP];
    char agent_dir[PATH_CAP];
    if (!raw_agent_dir) {
        if (!expand_home("~/.pi/agent", default_agent_dir, sizeof(default_agent_dir))) {
            exec_node_fallback(dist_dir, argc, argv);
        }
        raw_agent_dir = default_agent_dir;
    }
    if (!path_resolve_posix(raw_agent_dir, agent_dir, sizeof(agent_dir))) {
        exec_node_fallback(dist_dir, argc, argv);
    }

    /* Compute base runtimeDir identically to resolveInteractiveHostPaths(). */
    char base_runtime_dir[PATH_CAP];
    const char *env_runtime = getenv("PI_FABRIC_UI_HOST_DIR");
    if (env_runtime && env_runtime[0]) {
        if (!path_resolve_posix(env_runtime, base_runtime_dir, sizeof(base_runtime_dir))) {
            exec_node_fallback(dist_dir, argc, argv);
        }
    } else {
        char agent_hash[9];
        sha256_hex_prefix((const uint8_t *)agent_dir, strlen(agent_dir), agent_hash, 8u);
        char tmpdir[PATH_CAP];
        if (!get_tmpdir_clean(tmpdir, sizeof(tmpdir))) {
            exec_node_fallback(dist_dir, argc, argv);
        }
        int rn = snprintf(
            base_runtime_dir, sizeof(base_runtime_dir),
            "%s/pf-ui-%lu-%s-%.8s",
            tmpdir, (unsigned long)getuid(), agent_hash, build_hash
        );
        if (rn < 0 || (size_t)rn >= sizeof(base_runtime_dir)) {
            exec_node_fallback(dist_dir, argc, argv);
        }
        /* Keep AF_UNIX sun_path well under macOS's 104-byte limit even with -s63/h.sock. */
        if ((size_t)rn + sizeof("-s63/h.sock") >= 100u) {
            rn = snprintf(
                base_runtime_dir, sizeof(base_runtime_dir),
                "/tmp/pf-ui-%lu-%s-%.8s",
                (unsigned long)getuid(), agent_hash, build_hash
            );
            if (rn < 0 || (size_t)rn >= sizeof(base_runtime_dir)) {
                exec_node_fallback(dist_dir, argc, argv);
            }
        }
    }

    int max_shards = parse_env_int("PI_FABRIC_UI_HOST_SHARDS", PFU2_DEFAULT_MAX_SHARDS, 1, PFU2_MAX_SHARDS_CAP);
    int max_windows = parse_env_int("PI_FABRIC_UI_HOST_MAX_WINDOWS", PFU2_DEFAULT_MAX_WINDOWS, 1, 100000);
    int pinned_shard = parse_window_shard_index(attach_window_id);
    int target_shard = pinned_shard >= 0
        ? pinned_shard
        : select_initial_shard(base_runtime_dir, max_shards, max_windows);

    int sock_fd = ensure_connected_shard(
        dist_dir, agent_dir, base_runtime_dir, build_hash,
        target_shard, max_shards, max_windows
    );
    if (sock_fd < 0) {
        exec_node_fallback(dist_dir, argc, argv);
    }

    g_stdin_is_tty = (isatty(STDIN_FILENO) == 1);
    atexit(restore_terminal_atexit);
    if (!setup_signals()) {
        close(sock_fd);
        exec_node_fallback(dist_dir, argc, argv);
    }

    /* Take and clear PI_PROGRAM_RESUME_TOKEN so nested spawns don't re-consume it. */
    char resume_token[256] = {0};
    const char *env_resume = getenv("PI_PROGRAM_RESUME_TOKEN");
    if (env_resume && env_resume[0]) {
        (void)str_copy_checked(resume_token, sizeof(resume_token), env_resume);
        (void)unsetenv("PI_PROGRAM_RESUME_TOKEN");
    }

    if (!send_attach_frame(sock_fd, argc, argv, attach_window_id, resume_token[0] ? resume_token : NULL)) {
        close(sock_fd);
        exec_node_fallback(dist_dir, argc, argv);
    }

    set_proxy_process_name(argc, argv);

    int code = run_session_loop(
        &sock_fd, dist_dir, agent_dir, base_runtime_dir, build_hash,
        max_shards, max_windows, argc, argv, attach_window_id,
        resume_token[0] ? resume_token : NULL
    );
    if (sock_fd >= 0) close(sock_fd);
    if (code == -2) {
        exec_node_fallback(dist_dir, argc, argv);
    }
    return code;
}

/*
 * pi-fabric-exec.c — Zero-heap POSIX native posix_spawnp exec forwarder for pi-fabric.
 *
 * Keeps a tiny long-lived worker parked on stdin waiting for binary ("PFX1")
 * direct-exec requests. For each request, it launches argv[0..argc-1] directly
 * via posix_spawnp() (bypassing /bin/sh startup and Node child_process wrapper
 * overhead), places the child in its own process group (POSIX_SPAWN_SETPGROUP),
 * streams merged stdout+stderr in 32 KiB static chunks, enforces monotonic
 * deadlines and explicit cancel frames with SIGKILL(-pgid), reaps waitpid(),
 * and returns to "/" so idle workers never hold directory references.
 *
 * Memory safety invariants:
 *   - ZERO dynamic heap allocation (malloc/calloc/realloc/free forbidden at
 *     compile time).
 *   - Fixed static request, environment, argv, and streaming buffers with
 *     explicit bounds checking.
 *   - Compiled with -std=c11 -Wall -Wextra -Werror -Wpedantic -Wconversion
 *     -Wshadow -Wformat=2 -fstack-protector-strong.
 */

#if defined(__APPLE__)
#define _DARWIN_C_SOURCE 1
#else
#define _XOPEN_SOURCE 700
#endif

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* Enforce zero-heap invariant at compile time. */
#define malloc  PI_FABRIC_FORBIDDEN_MALLOC
#define calloc  PI_FABRIC_FORBIDDEN_CALLOC
#define realloc PI_FABRIC_FORBIDDEN_REALLOC
#define free    PI_FABRIC_FORBIDDEN_FREE
#define strdup  PI_FABRIC_FORBIDDEN_STRDUP
#define strndup PI_FABRIC_FORBIDDEN_STRNDUP

extern char **environ;

/* Protocol v1 constants. */
#define PFX1_MAX_PAYLOAD_BYTES  65536u
#define PFX1_MAX_ARGC           256u
#define PFX1_MAX_ENV_DELTA      64u
#define PFX1_MAX_ENVP           2048u
#define PFX1_STREAM_CHUNK_BYTES 32768u

enum {
    MSG_EXEC   = 0x01,
    MSG_CANCEL = 0x02
};

enum {
    TAG_PID  = 0x01,
    TAG_DATA = 0x02,
    TAG_EXIT = 0x03
};

enum {
    OUTCOME_NORMAL         = 0,
    OUTCOME_TIMED_OUT      = 1,
    OUTCOME_CANCELLED      = 2,
    OUTCOME_SPAWN_FALLBACK = 3
};

/* Static buffers (zero heap). */
static uint8_t  g_req_buf[PFX1_MAX_PAYLOAD_BYTES];
/* String storage with room for added NUL terminators (cwd + argc + set + unset). */
static char     g_str_pool[PFX1_MAX_PAYLOAD_BYTES + PFX1_MAX_ARGC + (PFX1_MAX_ENV_DELTA * 2u) + 16u];
static char    *g_argv[PFX1_MAX_ARGC + 1u];
static char    *g_env_set[PFX1_MAX_ENV_DELTA];
static size_t   g_env_set_key_len[PFX1_MAX_ENV_DELTA];
static char    *g_env_unset[PFX1_MAX_ENV_DELTA];
static size_t   g_env_unset_len[PFX1_MAX_ENV_DELTA];
static char    *g_envp[PFX1_MAX_ENVP + 1u];
static uint8_t  g_io_buf[PFX1_STREAM_CHUNK_BYTES];

static uint16_t read_u16_le(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | (uint16_t)((uint16_t)p[1] << 8u));
}

static uint32_t read_u32_le(const uint8_t *p) {
    return (uint32_t)p[0]
        | ((uint32_t)p[1] << 8u)
        | ((uint32_t)p[2] << 16u)
        | ((uint32_t)p[3] << 24u);
}

static void write_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xffu);
    p[1] = (uint8_t)((v >> 8u) & 0xffu);
    p[2] = (uint8_t)((v >> 16u) & 0xffu);
    p[3] = (uint8_t)((v >> 24u) & 0xffu);
}

static uint64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return ((uint64_t)ts.tv_sec * 1000u) + ((uint64_t)ts.tv_nsec / 1000000u);
}

static int read_exact(int fd, uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = read(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) {
            return (off == 0) ? 0 : -1;
        }
        off += (size_t)n;
    }
    return 1;
}

static bool write_all(int fd, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        off += (size_t)n;
    }
    return true;
}

static bool send_pid(pid_t pid) {
    uint8_t frame[5];
    frame[0] = TAG_PID;
    write_u32_le(frame + 1, (uint32_t)pid);
    return write_all(STDOUT_FILENO, frame, sizeof(frame));
}

static bool send_data(const uint8_t *data, size_t len) {
    if (len == 0) return true;
    uint8_t header[5];
    header[0] = TAG_DATA;
    write_u32_le(header + 1, (uint32_t)len);
    if (!write_all(STDOUT_FILENO, header, sizeof(header))) return false;
    return write_all(STDOUT_FILENO, data, len);
}

static bool send_exit(int32_t exit_code, uint8_t outcome) {
    uint8_t frame[6];
    frame[0] = TAG_EXIT;
    write_u32_le(frame + 1, (uint32_t)exit_code);
    frame[5] = outcome;
    return write_all(STDOUT_FILENO, frame, sizeof(frame));
}

static bool copy_len_str(
    const uint8_t *src,
    size_t src_len,
    size_t *src_off,
    size_t *pool_off,
    char **out_ptr,
    size_t *out_len
) {
    if (*src_off + 2u > src_len) return false;
    uint16_t len = read_u16_le(src + *src_off);
    *src_off += 2u;
    if (*src_off + (size_t)len > src_len) return false;
    if (*pool_off + (size_t)len + 1u > sizeof(g_str_pool)) return false;
    char *dst = g_str_pool + *pool_off;
    if (len > 0u) {
        /* Reject embedded NUL bytes inside path/argv/env strings. */
        if (memchr(src + *src_off, '\0', (size_t)len) != NULL) return false;
        memcpy(dst, src + *src_off, (size_t)len);
    }
    dst[len] = '\0';
    *src_off += (size_t)len;
    *pool_off += (size_t)len + 1u;
    *out_ptr = dst;
    if (out_len != NULL) *out_len = (size_t)len;
    return true;
}

static bool env_key_matches(const char *entry, const char *key, size_t key_len) {
    return strncmp(entry, key, key_len) == 0 && entry[key_len] == '=';
}

static bool build_envp(uint16_t set_count, uint16_t unset_count) {
    size_t env_idx = 0;
    if (environ != NULL) {
        for (size_t i = 0; environ[i] != NULL; i++) {
            const char *entry = environ[i];
            bool skip = false;
            for (uint16_t u = 0; u < unset_count; u++) {
                if (env_key_matches(entry, g_env_unset[u], g_env_unset_len[u])) {
                    skip = true;
                    break;
                }
            }
            if (!skip) {
                for (uint16_t s = 0; s < set_count; s++) {
                    if (env_key_matches(entry, g_env_set[s], g_env_set_key_len[s])) {
                        skip = true;
                        break;
                    }
                }
            }
            if (skip) continue;
            if (env_idx >= PFX1_MAX_ENVP) return false;
            g_envp[env_idx++] = environ[i];
        }
    }
    for (uint16_t s = 0; s < set_count; s++) {
        if (env_idx >= PFX1_MAX_ENVP) return false;
        g_envp[env_idx++] = g_env_set[s];
    }
    g_envp[env_idx] = NULL;
    return true;
}

static void kill_group(pid_t pid) {
    if (pid <= 0) return;
    (void)kill(-pid, SIGKILL);
    (void)kill(pid, SIGKILL);
}

static int32_t decode_wait_status(int status) {
    if (WIFEXITED(status)) {
        return (int32_t)WEXITSTATUS(status);
    }
    if (WIFSIGNALED(status)) {
        return (int32_t)(128 + WTERMSIG(status));
    }
    return 1;
}

static bool handle_exec(uint32_t payload_len) {
    if (payload_len > PFX1_MAX_PAYLOAD_BYTES || payload_len < 10u) {
        return false;
    }
    if (read_exact(STDIN_FILENO, g_req_buf, (size_t)payload_len) != 1) {
        return false;
    }

    size_t off = 0;
    size_t pool_off = 0;
    uint32_t timeout_ms = read_u32_le(g_req_buf + off);
    off += 4u;

    char *cwd = NULL;
    size_t cwd_len = 0;
    if (!copy_len_str(g_req_buf, payload_len, &off, &pool_off, &cwd, &cwd_len)) {
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }
    if (cwd_len == 0u || cwd[0] != '/') {
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }

    if (off + 2u > payload_len) return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    uint16_t argc = read_u16_le(g_req_buf + off);
    off += 2u;
    if (argc == 0u || argc > PFX1_MAX_ARGC) {
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }
    for (uint16_t i = 0; i < argc; i++) {
        size_t arg_len = 0;
        if (!copy_len_str(g_req_buf, payload_len, &off, &pool_off, &g_argv[i], &arg_len)) {
            return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
        }
        if (i == 0u && arg_len == 0u) {
            return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
        }
    }
    g_argv[argc] = NULL;

    if (off + 2u > payload_len) return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    uint16_t set_count = read_u16_le(g_req_buf + off);
    off += 2u;
    if (set_count > PFX1_MAX_ENV_DELTA) {
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }
    for (uint16_t i = 0; i < set_count; i++) {
        size_t len = 0;
        if (!copy_len_str(g_req_buf, payload_len, &off, &pool_off, &g_env_set[i], &len)) {
            return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
        }
        const char *eq = memchr(g_env_set[i], '=', len);
        if (eq == NULL || eq == g_env_set[i]) {
            return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
        }
        g_env_set_key_len[i] = (size_t)(eq - g_env_set[i]);
    }

    if (off + 2u > payload_len) return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    uint16_t unset_count = read_u16_le(g_req_buf + off);
    off += 2u;
    if (unset_count > PFX1_MAX_ENV_DELTA) {
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }
    for (uint16_t i = 0; i < unset_count; i++) {
        size_t len = 0;
        if (!copy_len_str(g_req_buf, payload_len, &off, &pool_off, &g_env_unset[i], &len)) {
            return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
        }
        if (len == 0u) {
            return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
        }
        g_env_unset_len[i] = len;
    }

    if (off != (size_t)payload_len) {
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }

    char **spawn_envp = environ;
    if (set_count > 0u || unset_count > 0u) {
        if (!build_envp(set_count, unset_count)) {
            return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
        }
        spawn_envp = g_envp;
    }

    if (chdir(cwd) != 0) {
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }

    int pfd[2];
    if (pipe(pfd) != 0) {
        (void)chdir("/");
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }

    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    if (posix_spawn_file_actions_init(&fa) != 0) {
        close(pfd[0]);
        close(pfd[1]);
        (void)chdir("/");
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }
    if (posix_spawnattr_init(&attr) != 0) {
        posix_spawn_file_actions_destroy(&fa);
        close(pfd[0]);
        close(pfd[1]);
        (void)chdir("/");
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }

    sigset_t sigdef;
    sigemptyset(&sigdef);
    sigaddset(&sigdef, SIGPIPE);
    (void)posix_spawnattr_setsigdefault(&attr, &sigdef);
    (void)posix_spawnattr_setpgroup(&attr, 0);
    (void)posix_spawnattr_setflags(&attr, (short)(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF));

    (void)posix_spawn_file_actions_addopen(&fa, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    (void)posix_spawn_file_actions_adddup2(&fa, pfd[1], STDOUT_FILENO);
    (void)posix_spawn_file_actions_adddup2(&fa, pfd[1], STDERR_FILENO);
    (void)posix_spawn_file_actions_addclose(&fa, pfd[0]);
    (void)posix_spawn_file_actions_addclose(&fa, pfd[1]);

    pid_t child_pid = -1;
    int spawn_err = posix_spawnp(&child_pid, g_argv[0], &fa, &attr, g_argv, spawn_envp);

    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&attr);
    close(pfd[1]);
    (void)chdir("/");

    if (spawn_err != 0 || child_pid <= 0) {
        close(pfd[0]);
        return send_exit(-1, OUTCOME_SPAWN_FALLBACK);
    }

    if (!send_pid(child_pid)) {
        kill_group(child_pid);
        close(pfd[0]);
        while (waitpid(child_pid, NULL, 0) < 0 && errno == EINTR) {}
        return false;
    }

    /* Non-blocking read pipe so poll loop never stalls between chunks. */
    int fl = fcntl(pfd[0], F_GETFL, 0);
    if (fl >= 0) {
        (void)fcntl(pfd[0], F_SETFL, fl | O_NONBLOCK);
    }

    uint64_t deadline = (timeout_ms > 0u) ? (monotonic_ms() + (uint64_t)timeout_ms) : 0u;
    uint8_t outcome = OUTCOME_NORMAL;
    bool pipe_open = true;
    bool stdin_closed = false;

    while (pipe_open) {
        int poll_timeout = -1;
        if (deadline > 0u) {
            uint64_t now = monotonic_ms();
            if (now >= deadline) {
                outcome = OUTCOME_TIMED_OUT;
                kill_group(child_pid);
                break;
            }
            uint64_t rem = deadline - now;
            poll_timeout = (rem > (uint64_t)INT_MAX) ? INT_MAX : (int)rem;
        }

        struct pollfd fds[2];
        fds[0].fd = pfd[0];
        fds[0].events = POLLIN;
        fds[0].revents = 0;
        nfds_t nfds = 1;
        if (!stdin_closed) {
            fds[1].fd = STDIN_FILENO;
            fds[1].events = POLLIN;
            fds[1].revents = 0;
            nfds = 2;
        }

        int rc = poll(fds, nfds, poll_timeout);
        if (rc < 0) {
            if (errno == EINTR) continue;
            kill_group(child_pid);
            close(pfd[0]);
            while (waitpid(child_pid, NULL, 0) < 0 && errno == EINTR) {}
            return false;
        }
        if (rc == 0) {
            outcome = OUTCOME_TIMED_OUT;
            kill_group(child_pid);
            break;
        }

        if (fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            for (;;) {
                ssize_t n = read(pfd[0], g_io_buf, sizeof(g_io_buf));
                if (n > 0) {
                    if (!send_data(g_io_buf, (size_t)n)) {
                        kill_group(child_pid);
                        close(pfd[0]);
                        while (waitpid(child_pid, NULL, 0) < 0 && errno == EINTR) {}
                        return false;
                    }
                    continue;
                }
                if (n == 0) {
                    pipe_open = false;
                    break;
                }
                if (errno == EINTR) continue;
                if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                pipe_open = false;
                break;
            }
        }

        if (nfds == 2 && (fds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
            uint8_t ctrl = 0;
            ssize_t n = read(STDIN_FILENO, &ctrl, 1u);
            if (n <= 0) {
                /* Parent closed stdin — tear down child and exit cleanly. */
                stdin_closed = true;
                kill_group(child_pid);
                close(pfd[0]);
                while (waitpid(child_pid, NULL, 0) < 0 && errno == EINTR) {}
                return false;
            }
            if (ctrl == MSG_CANCEL) {
                outcome = OUTCOME_CANCELLED;
                kill_group(child_pid);
                break;
            }
        }
    }

    close(pfd[0]);

    int status = 0;
    pid_t waited;
    do {
        waited = waitpid(child_pid, &status, 0);
    } while (waited < 0 && errno == EINTR);

    int32_t exit_code = (waited == child_pid) ? decode_wait_status(status) : 1;
    return send_exit(exit_code, outcome);
}

int main(void) {
    (void)signal(SIGPIPE, SIG_IGN);
    (void)chdir("/");

    const uint8_t magic[4] = { 'P', 'F', 'X', '1' };
    if (!write_all(STDOUT_FILENO, magic, sizeof(magic))) {
        return 1;
    }

    for (;;) {
        uint8_t tag = 0;
        int got = read_exact(STDIN_FILENO, &tag, 1u);
        if (got == 0) {
            return 0;
        }
        if (got < 0) {
            return 1;
        }
        if (tag == MSG_CANCEL) {
            /* Late cancel after child already exited; safely ignore. */
            continue;
        }
        if (tag != MSG_EXEC) {
            return 1;
        }
        uint8_t len_buf[4];
        if (read_exact(STDIN_FILENO, len_buf, sizeof(len_buf)) != 1) {
            return 1;
        }
        uint32_t payload_len = read_u32_le(len_buf);
        if (!handle_exec(payload_len)) {
            return 1;
        }
    }
}

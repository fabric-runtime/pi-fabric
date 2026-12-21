//! Prove the PFX2 allocation guards and reproduce the standalone Rust module.
use gdp_wired::prelude::*;

gdp_rule! {
    crate = ::gdp_wired::ir;
    pub rule ExecLimits {
        inputs { count: Nat }
        state {}
        flags {
            payload = count >= 16 && count <= 65536;
            argv = count > 0 && count <= 256;
            env = count <= 64;
        }
        step {}
        step_law payload_range("payload accepts exactly 16 through 65536 bytes") {
            then { (flag::payload && count > 15 && count < 65537)
                || (!flag::payload && (count < 16 || count > 65536)) }
        }
        step_law argv_range("argv accepts exactly 1 through 256 entries") {
            then { (flag::argv && count >= 1 && count < 257)
                || (!flag::argv && (count == 0 || count > 256)) }
        }
        step_law env_range("each environment list accepts zero through 64 entries") {
            then { (flag::env && count < 65) || (!flag::env && count > 64) }
        }
    }
}

fn main() {
    let machine = ExecLimits::machine();
    let laws = ExecLimits::step_laws();
    assert_eq!(laws.len(), 3);
    let v = prove_steps(&machine, &[], &laws);
    assert!(v.proven && v.checked && v.assumes.is_empty(), "{v:?}");

    // A miswired guard must yield a counterexample, never a timeout.
    for (target, wrong) in [("payload", "argv"), ("argv", "env"), ("env", "payload")] {
        let mut broken = machine.clone();
        let flags = broken.step.flags.as_mut().unwrap();
        flags.insert(target.into(), flags[wrong].clone());
        let v = prove_steps(&broken, &[], &laws);
        assert!(
            !v.proven && v.stuck.as_deref() == Some("sat"),
            "{target}: {v:?}"
        );
    }

    let mut opts = EmitRsOptions::new().module_name("ExecLimits");
    for law in laws {
        opts = opts.provenance_law(law.name, v.proven, v.checked);
    }
    let output = emit_rust(&machine, &opts).unwrap();
    assert!(output.all_proven);
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../native/src/exec_limits.rs");
    if std::env::args().nth(1).as_deref() == Some("--generate") {
        std::fs::write(path, output.source).unwrap();
    } else {
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            output.source,
            "stale exec limits"
        );
    }
}

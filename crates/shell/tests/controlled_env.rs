//! A dedicated test process isolates the process-global environment mutation.

use std::{collections::HashMap, ffi::OsString};

use omp_shell::{Shell, ShellOptions, ShellRunOptions, cancel::CancelToken};

const SENTINEL: &str = "OMP_TEST_AMBIENT_CONTROLLED_ENV";

struct AmbientSentinel(Option<OsString>);

impl AmbientSentinel {
	fn set() -> Self {
		let previous = std::env::var_os(SENTINEL);
		// SAFETY: this binary has one test, and its runtime starts only after
		// this mutation. No other thread reads or writes the environment yet.
		unsafe { std::env::set_var(SENTINEL, "ambient-only") };
		Self(previous)
	}
}

impl Drop for AmbientSentinel {
	fn drop(&mut self) {
		// SAFETY: the runtime and shells have been dropped before this guard.
		unsafe {
			if let Some(previous) = &self.0 {
				std::env::set_var(SENTINEL, previous);
			} else {
				std::env::remove_var(SENTINEL);
			}
		}
	}
}

#[test]
fn controlled_shell_excludes_ambient_env_and_preserves_selected_values() {
	let _ambient = AmbientSentinel::set();
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("runtime");
	runtime.block_on(async {
		for (inherit_env, expected) in [
			(Some(false), ""),
			(None, "ambient-only"),
			(Some(true), "ambient-only"),
		] {
			let shell = Shell::new(Some(ShellOptions {
				session_env: Some(HashMap::from([
					("OMP_SELECTED_VALUE".into(), "  exact value  ".into()),
					("TMPDIR".into(), "/tmp/../selected temp/".into()),
				])),
				inherit_env,
				..Default::default()
			}));
			assert_eq!(shell.inherits_env(), inherit_env.unwrap_or(true));
			let (tx, rx) = flume::unbounded();
			let result = shell
				.run(
					ShellRunOptions {
						command: format!("printf '<%s><%s><%s>' \"${{{SENTINEL}-}}\" \"$OMP_SELECTED_VALUE\" \"$TMPDIR\""),
						..Default::default()
					},
					Some(tx),
					CancelToken::default(),
				)
				.await
				.expect("shell execution");
			assert_eq!(result.exit_code, Some(0));
			let output: String = rx.try_iter().collect();
			assert_eq!(output, format!("<{expected}><  exact value  ></tmp/../selected temp/>"));
		}
	});
}

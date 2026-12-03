//! Descobre como subir um projeto ("npm run dev", "cargo run"...) e sobe num terminal novo.

use std::{path::Path, process::Command};

use serde::Serialize;

#[derive(Debug, PartialEq, Serialize)]
pub struct Runner {
    program: String,
    args: Vec<String>,
    /// como aparece para a pessoa, ex.: "pnpm run dev"
    pub label: String,
}

fn runner(program: &str, args: &[&str]) -> Runner {
    Runner {
        program: program.into(),
        args: args.iter().map(|a| a.to_string()).collect(),
        label: [program].iter().chain(args).copied().collect::<Vec<_>>().join(" "),
    }
}

/// O comando de desenvolvimento do projeto em `dir`, pelo que existe na pasta.
// ponytail: cobre Node, Rust e Django; outros (Go, Rails, Laravel) entram aqui
// quando alguém precisar.
pub fn detect(dir: &Path) -> Option<Runner> {
    if let Ok(text) = std::fs::read_to_string(dir.join("package.json")) {
        let pkg: serde_json::Value = serde_json::from_str(&text).ok()?;
        let script = ["dev", "start", "serve"].into_iter().find(|s| pkg["scripts"][s].is_string())?;
        let manager = [("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("bun.lock", "bun")]
            .into_iter()
            .find(|(lock, _)| dir.join(lock).exists())
            .map_or("npm", |(_, m)| m);
        return Some(runner(manager, &["run", script]));
    }
    if dir.join("Cargo.toml").exists() {
        return Some(runner("cargo", &["run"]));
    }
    if dir.join("manage.py").exists() {
        return Some(runner("python", &["manage.py", "runserver"]));
    }
    None
}

/// Sobe o projeto num terminal próprio, para a pessoa ver os logs e fechar quando quiser.
pub fn start(dir: &Path) -> Result<String, String> {
    if !dir.is_dir() {
        return Err("Essa pasta não existe mais.".into());
    }
    let r = detect(dir).ok_or("Não achei como iniciar esse projeto (sem script dev/start).")?;
    // `cmd /k` mantém a janela aberta se o servidor cair, para o erro continuar visível.
    // O programa e os argumentos vêm só da lista fixa acima; a pasta vai em current_dir.
    let mut cmd = Command::new("cmd");
    cmd.args(["/k", &r.program]).args(&r.args).current_dir(dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x10;
        cmd.creation_flags(CREATE_NEW_CONSOLE);
    }
    cmd.spawn().map_err(|e| format!("Não deu para iniciar: {e}"))?;
    Ok(r.label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_runner_from_project_files() {
        let tmp = std::env::temp_dir().join(format!("dockinha-runner-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        assert_eq!(detect(&tmp), None);

        std::fs::write(tmp.join("package.json"), r#"{"scripts":{"start":"node .","dev":"vite"}}"#).unwrap();
        assert_eq!(detect(&tmp).unwrap().label, "npm run dev");
        std::fs::write(tmp.join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(detect(&tmp).unwrap().label, "pnpm run dev");

        std::fs::write(tmp.join("package.json"), r#"{"scripts":{"build":"tsc"}}"#).unwrap();
        assert_eq!(detect(&tmp), None, "sem dev/start/serve não chuta nada");

        std::fs::remove_dir_all(&tmp).unwrap();
        // o próprio dockinha é um projeto Rust
        assert_eq!(detect(Path::new(env!("CARGO_MANIFEST_DIR"))).unwrap().label, "cargo run");
    }
}

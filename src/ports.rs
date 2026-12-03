//! Descobre quem está ouvindo em cada porta TCP e adivinha de qual projeto é.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use netstat2::{AddressFamilyFlags as Af, ProtocolFlags, ProtocolSocketInfo, TcpState};
use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

#[derive(Serialize)]
pub struct PortInfo {
    port: u16,
    pid: u32,
    /// ouvindo em algo além de localhost (0.0.0.0, IP da rede...)
    exposed: bool,
    name: String,
    stack: Option<&'static str>,
    dev: bool,
    /// qual das pastas escolhidas contém esse projeto
    folder: Option<String>,
    project: Option<String>,
    root: Option<String>,
    cmd: String,
    memory: u64,
    started: u64,
}

// ponytail: heurística por nome de processo; `java`/`node` de apps que não são
// de dev também caem aqui. Trocar por regras configuráveis se incomodar.
/// Nome do processo (sem .exe, sem versão) -> rótulo. Runtimes e infra de dev.
const KNOWN: &[(&str, &str)] = &[
    ("node", "Node.js"),
    ("bun", "Bun"),
    ("deno", "Deno"),
    ("python", "Python"),
    ("pythonw", "Python"),
    ("uvicorn", "Uvicorn"),
    ("gunicorn", "Gunicorn"),
    ("php", "PHP"),
    ("php-cgi", "PHP"),
    ("ruby", "Ruby"),
    ("java", "Java"),
    ("javaw", "Java"),
    ("dotnet", ".NET"),
    ("go", "Go"),
    ("cargo", "Rust"),
    ("beam.smp", "Elixir"),
    ("erl", "Erlang"),
    ("postgres", "Postgres"),
    ("mysqld", "MySQL"),
    ("mariadbd", "MariaDB"),
    ("redis-server", "Redis"),
    ("mongod", "MongoDB"),
    ("memcached", "Memcached"),
    ("sqlservr", "SQL Server"),
    ("nginx", "Nginx"),
    ("httpd", "Apache"),
    ("caddy", "Caddy"),
    ("com.docker.backend", "Docker"),
    ("docker-proxy", "Docker"),
    ("dockerd", "Docker"),
    ("wslrelay", "WSL"),
    ("ollama", "Ollama"),
    ("ngrok", "ngrok"),
    ("cloudflared", "Cloudflare Tunnel"),
    ("mailpit", "Mailpit"),
    ("minio", "MinIO"),
];

/// Pedaço da linha de comando -> framework. Em ordem de prioridade.
const FRAMEWORKS: &[(&str, &str)] = &[
    ("next", "Next.js"),
    ("nuxt", "Nuxt"),
    ("nuxi", "Nuxt"),
    ("astro", "Astro"),
    ("remix", "Remix"),
    ("@angular", "Angular"),
    ("@nestjs", "NestJS"),
    ("nest", "NestJS"),
    ("expo", "Expo"),
    ("metro", "Metro"),
    ("storybook", "Storybook"),
    ("prisma", "Prisma"),
    ("wrangler", "Wrangler"),
    ("react-scripts", "Create React App"),
    ("vite", "Vite"),
    ("webpack", "Webpack"),
    ("webpack-dev-server", "Webpack"),
    ("json-server", "JSON Server"),
    ("http-server", "http-server"),
    ("manage.py", "Django"),
    ("django", "Django"),
    ("fastapi", "FastAPI"),
    ("uvicorn", "Uvicorn"),
    ("flask", "Flask"),
    ("streamlit", "Streamlit"),
    ("jupyter", "Jupyter"),
    ("jupyter-lab", "Jupyter"),
    ("http.server", "http.server"),
    ("rails", "Rails"),
    ("artisan", "Laravel"),
];

/// Arquivo que marca a raiz de um projeto -> linguagem.
const MARKERS: &[(&str, &str)] = &[
    ("package.json", "Node.js"),
    ("deno.json", "Deno"),
    ("Cargo.toml", "Rust"),
    ("go.mod", "Go"),
    ("pyproject.toml", "Python"),
    ("requirements.txt", "Python"),
    ("composer.json", "PHP"),
    ("Gemfile", "Ruby"),
    ("pom.xml", "Java"),
    ("build.gradle", "Java"),
    ("build.gradle.kts", "Kotlin"),
    ("mix.exs", "Elixir"),
    ("pubspec.yaml", "Dart"),
    (".git", ""),
];

/// (porta, pid) -> exposta na rede? Junta IPv4 e IPv6 da mesma porta.
fn listeners() -> BTreeMap<(u16, u32), bool> {
    let mut out = BTreeMap::new();
    let Ok(sockets) = netstat2::get_sockets_info(Af::IPV4 | Af::IPV6, ProtocolFlags::TCP) else {
        return out;
    };
    for s in sockets {
        let ProtocolSocketInfo::Tcp(tcp) = s.protocol_socket_info else { continue };
        if tcp.state != TcpState::Listen {
            continue;
        }
        let Some(&pid) = s.associated_pids.first() else { continue };
        *out.entry((tcp.local_port, pid)).or_default() |= !tcp.local_addr.is_loopback();
    }
    out
}

/// (runtime/infra conhecido, framework) a partir do nome do processo e da linha de comando.
fn classify(name: &str, cmd: &[String]) -> (Option<&'static str>, Option<&'static str>) {
    let name = name.to_ascii_lowercase();
    // "python3.12.exe" -> "python"
    let name = name
        .trim_end_matches(".exe")
        .trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    let runtime = KNOWN.iter().find(|(k, _)| *k == name).map(|(_, label)| *label);

    // ponytail: casa por pedaço de caminho, então um projeto numa pasta chamada
    // "vite" vira "Vite". Ler o package.json do projeto se precisar de certeza.
    let line = cmd.join(" ").to_ascii_lowercase();
    let tokens: Vec<&str> = line.split(['\\', '/', ' ', '"', '=']).collect();
    let framework = FRAMEWORKS
        .iter()
        .find(|(k, _)| {
            tokens
                .iter()
                .any(|t| t == k || t.rsplit_once('.').is_some_and(|(stem, _)| stem == *k))
        })
        .map(|(_, label)| *label);
    (runtime, framework)
}

/// `p` sem o prefixo `base`, ignorando maiúsculas (caminhos do Windows).
fn under<'a>(p: &'a Path, base: &Path) -> Option<&'a Path> {
    let mut rest = p.components();
    for b in base.components() {
        if !rest.next()?.as_os_str().eq_ignore_ascii_case(b.as_os_str()) {
            return None;
        }
    }
    Some(rest.as_path())
}

/// Sobe a partir de `start` até achar um marcador de projeto. Para antes da
/// home e da raiz do disco (um package.json perdido lá não é projeto) e pula
/// node_modules (o package.json de uma dependência não é a raiz).
fn find_root(start: &Path, home: Option<&Path>) -> Option<(PathBuf, &'static str)> {
    start
        .ancestors()
        .take(10)
        .take_while(|d| d.parent().is_some() && Some(*d) != home)
        .filter(|d| !d.components().any(|c| c.as_os_str() == "node_modules"))
        .find_map(|d| {
            MARKERS
                .iter()
                .find(|(m, _)| d.join(m).exists())
                .map(|(_, lang)| (d.to_path_buf(), *lang))
        })
}

impl PortInfo {
    pub fn is_dev(&self) -> bool {
        self.dev
    }
}

pub fn scan(folders: &[String]) -> Vec<PortInfo> {
    let found = listeners();
    let pids: Vec<Pid> = found.keys().map(|&(_, pid)| Pid::from_u32(pid)).collect();
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        true,
        ProcessRefreshKind::nothing()
            .with_memory()
            .with_cwd(UpdateKind::Always)
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always),
    );
    let home = std::env::home_dir();

    found
        .into_iter()
        .map(|((port, pid), exposed)| {
            let p = sys.process(Pid::from_u32(pid));
            let name = p.map_or("Sistema".into(), |p| p.name().to_string_lossy().into_owned());
            let cmd: Vec<String> = p
                .map(|p| p.cmd().iter().map(|a| a.to_string_lossy().into_owned()).collect())
                .unwrap_or_default();
            let (runtime, framework) = classify(&name, &cmd);

            // Onde esse processo "mora": pasta atual, caminhos passados como
            // argumento e, para binários compilados, o próprio executável.
            let args = cmd.iter().skip(1).map(Path::new).filter(|a| a.is_absolute());
            let exe = p.and_then(|p| p.exe()).and_then(Path::parent);
            let project_paths: Vec<&Path> = p
                .and_then(|p| p.cwd())
                .into_iter()
                .chain(args)
                .chain(exe.filter(|_| runtime.is_none()))
                .collect();
            let marked = project_paths.iter().find_map(|d| find_root(d, home.as_deref()));

            // Dentro de uma das pastas escolhidas? Sem marcador, o projeto é a
            // primeira subpasta dela.
            let inside = project_paths.iter().copied().chain(exe).find_map(|d| {
                folders.iter().find_map(|folder| {
                    let base = Path::new(folder);
                    let first = under(d, base)?.components().next();
                    let sub = first.map_or(base.to_path_buf(), |c| base.join(c));
                    Some((folder.clone(), if sub.is_dir() { sub } else { base.to_path_buf() }))
                })
            });

            let lang = marked.as_ref().map(|(_, lang)| *lang).filter(|l| !l.is_empty());
            let (folder, inside) = inside.unzip();
            let root = marked.as_ref().map(|(dir, _)| dir.clone()).or(inside);
            PortInfo {
                port,
                pid,
                exposed,
                stack: framework.or(runtime).or(lang),
                dev: runtime.is_some() || marked.is_some(),
                folder,
                project: root
                    .as_ref()
                    .and_then(|r| r.file_name())
                    .map(|n| n.to_string_lossy().into_owned()),
                root: root.map(|r| r.to_string_lossy().into_owned()),
                cmd: cmd.join(" "),
                memory: p.map_or(0, |p| p.memory()),
                started: p.map_or(0, |p| p.start_time()),
                name,
            }
        })
        .collect()
}

/// IP desta máquina na rede local. `connect` em UDP só escolhe a rota, não
/// envia nada (192.0.2.1 é um endereço reservado para documentação).
pub fn lan_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    Some(socket.local_addr().ok()?.ip().to_string())
}

pub fn kill(port: u16, pid: u32) -> Result<(), String> {
    if pid <= 4 || pid == std::process::id() {
        return Err("Esse processo é do sistema e não pode ser encerrado.".into());
    }
    // O PID pode ter sido reaproveitado desde a última leitura: só encerra
    // quem ainda está segurando a porta.
    if !listeners().contains_key(&(port, pid)) {
        return Err(format!("A porta {port} já estava livre."));
    }
    let pid = Pid::from_u32(pid);
    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::Some(&[pid]), true);
    // ponytail: encerra só o processo que segura a porta; percorrer os filhos
    // também se começarem a sobrar processos órfãos.
    match sys.process(pid) {
        Some(p) if p.kill() => Ok(()),
        _ => Err(format!("Não deu para encerrar a {port}. Abra o dockinha como administrador.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(s: &[&str]) -> Vec<String> {
        s.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn classifies_runtimes_and_frameworks() {
        let vite = cmd(&["node", r"E:\p\app\node_modules\vite\bin\vite.js"]);
        assert_eq!(classify("node.exe", &vite), (Some("Node.js"), Some("Vite")));
        let uvicorn = cmd(&["python", "-m", "uvicorn", "main:app"]);
        assert_eq!(classify("python3.12.exe", &uvicorn), (Some("Python"), Some("Uvicorn")));
        assert_eq!(classify("postgres.exe", &[]), (Some("Postgres"), None));
        // "nextgen" não é Next.js
        let plain = cmd(&["node", r"E:\nextgen\server.js"]);
        assert_eq!(classify("node.exe", &plain), (Some("Node.js"), None));
        assert_eq!(classify("Spotify.exe", &[]), (None, None));
    }

    #[test]
    fn under_ignores_case_and_respects_components() {
        let base = Path::new(r"E:\Projetos");
        assert_eq!(under(Path::new(r"e:\projetos\app\src"), base), Some(Path::new(r"app\src")));
        assert_eq!(under(Path::new(r"E:\ProjetosAntigos\app"), base), None);
    }

    #[test]
    fn finds_root_skipping_node_modules_and_home() {
        let tmp = std::env::temp_dir().join(format!("dockinha-test-{}", std::process::id()));
        let dep = tmp.join("app").join("node_modules").join("vite").join("bin");
        std::fs::create_dir_all(&dep).unwrap();
        std::fs::write(tmp.join("app").join("package.json"), "{}").unwrap();
        std::fs::write(dep.parent().unwrap().join("package.json"), "{}").unwrap();

        let root = find_root(&dep, None).map(|(dir, lang)| (dir, lang));
        assert_eq!(root, Some((tmp.join("app"), "Node.js")));
        // a "home" nunca é raiz de projeto
        assert_eq!(find_root(&tmp.join("app"), Some(&tmp.join("app"))), None);

        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn kills_only_the_process_holding_the_port() {
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};

        let script = "$l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); \
                      $l.Start(); $l.LocalEndpoint.Port; Start-Sleep 60";
        let mut child = Command::new("powershell")
            .args(["-NoProfile", "-Command", script])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let port: u16 = line.trim().parse().unwrap();

        assert!(kill(0, child.id()).is_err(), "porta que o processo não segura");
        assert!(child.try_wait().unwrap().is_none(), "ainda vivo");
        kill(port, child.id()).unwrap();
        assert!(!child.wait().unwrap().success());
        assert!(kill(port, child.id()).is_err(), "porta já livre");
    }

    #[test]
    fn scan_sees_a_port_we_open() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let me = scan(&[]).into_iter().find(|p| p.port == port).expect("porta não listada");
        assert_eq!(me.pid, std::process::id());
        assert!(!me.exposed);
        // o próprio teste roda de dentro do projeto: target/debug/deps -> Cargo.toml
        assert_eq!(me.project.as_deref(), Some("dockinha"));
        assert_eq!(me.folder, None);
        assert!(kill(port, me.pid).is_err(), "não pode encerrar a si mesmo");

        // a pasta escolhida é a pasta-mãe do projeto, digitada em outra caixa
        let parent = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let folders = [parent.to_string_lossy().to_uppercase()];
        let me = scan(&folders).into_iter().find(|p| p.port == port).unwrap();
        assert_eq!(me.folder.as_ref(), Some(&folders[0]));
        assert!(scan(&folders).iter().any(|p| p.folder.is_none()), "nem tudo é da pasta");

        // a própria pasta do projeto também conta (processo rodando na raiz dela)
        let own = [env!("CARGO_MANIFEST_DIR").to_string()];
        let me = scan(&own).into_iter().find(|p| p.port == port).unwrap();
        assert_eq!(me.folder.as_ref(), Some(&own[0]));
    }
}

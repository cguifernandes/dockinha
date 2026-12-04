# dockinha

Um app de bandeja para Windows que mostra **quais portas estão abertas no seu computador, de qual projeto é cada uma** e deixa encerrar, abrir ou iniciar com um clique.

Chega de `netstat -ano | findstr 3000` e caçar PID no Gerenciador de Tarefas.

![dockinha: lista de portas de desenvolvimento e favoritos](docs/screenshot.png)

## O que ele faz

- **Portas com nome de projeto.** Cada porta aparece com o projeto e a tecnologia (Next.js, Vite, FastAPI, Postgres…), descobertos pelo processo, pela linha de comando e pelos arquivos da pasta (`package.json`, `Cargo.toml`, `.git`…).
- **Abas:**
  - *Pastas*: só os projetos dentro das pastas que você escolher, agrupados por pasta.
  - *Dev*: tudo que parece servidor de desenvolvimento.
  - *Tudo*: todas as portas TCP, com as do sistema recolhidas num grupo à parte.
  - *Favoritos*: seus projetos fixados, com status (no ar, iniciando, parado).
  - *Atividade*: linha do tempo das portas de dev abrindo e fechando.
- **Ações:** abrir no navegador, abrir a pasta, encerrar (com confirmação), copiar `localhost`, o endereço na rede ou o comando.
- **Iniciar projeto:** sobe o projeto num terminal novo com o comando certo: `npm`/`pnpm`/`yarn`/`bun run dev`, `cargo run` ou `python manage.py runserver`.
- **Conflito de porta:** quando um projeto sobe na 3001 porque a 3000 já estava ocupada, o dockinha avisa quem está na 3000 e oferece liberar.
- **Busca rápida:** `/` ou `Ctrl+K` dentro do app, ou `Ctrl+Alt+P` de qualquer lugar do Windows. Buscar um número livre mostra "A porta 4000 está livre".
- **Bandeja:** clique para abrir, passe o mouse para ver quantas portas de dev estão abertas, e marque "Iniciar com o Windows" no menu do botão direito.

## Instalar

Por enquanto o dockinha é só para **Windows 10/11** e é compilado a partir do código.

Você precisa de:

- [Rust](https://rustup.rs) (stable)
- WebView2, que já vem no Windows 11

```powershell
git clone https://github.com/cguifernandes/dockinha.git
cd dockinha
cargo run --release
```

O executável fica em `target\release\dockinha.exe`. Ele não abre janela no início: procure o ícone da tomada na bandeja, perto do relógio.

> Se o processo foi aberto como administrador, o aviso de erro traz o botão "Encerrar como administrador". Ele pede permissão ao Windows só para aquele encerramento, sem abrir o dockinha inteiro como administrador.

## Desenvolvimento

```powershell
cargo run        # roda em modo debug
cargo test       # testes do Rust (leitura de portas, detecção de projeto, iniciar)
```

A interface é HTML, CSS e JavaScript puro em `ui/`, sem bundler. Ela vai embutida no executável, então depois de mexer nela rode `cargo run` de novo.

| Caminho | O quê |
| --- | --- |
| `src/main.rs` | janela, bandeja, atalho global e comandos chamados pela interface |
| `src/ports.rs` | leitura das portas e detecção de runtime, framework e projeto |
| `src/runner.rs` | descobre o comando de desenvolvimento de um projeto e o inicia |
| `ui/` | interface (`index.html`, `style.css`, `app.js`) |
| `ui/icons/` | conjunto de ícones próprio (um SVG por ícone + `style-spec.json`) |
| `icons/logo.svg` | logo; origem do `icon.ico` e do `tray.png` |

### Ícones

Os ícones da interface são SVGs em `ui/icons/`, todos com traço de 2px, cantos de 4px e `currentColor`. Depois de editar ou adicionar um, rode:

```powershell
python scripts/icons.py
```

Isso gera de novo o `ui/icons.js`, que é o que a interface usa.

## Contribuindo

Issues e pull requests são bem-vindos. Algumas ideias abertas:

- suporte a macOS e Linux (a leitura de portas já usa bibliotecas multiplataforma; falta a parte de iniciar projetos e o empacotamento)
- mais tipos de projeto para "Iniciar" (Go, Rails, Laravel…)
- detectar conflito lendo a configuração do projeto, em vez de usar a porta padrão do framework

## Licença

[MIT](LICENSE). A fonte Inter vai embutida sob a [SIL Open Font License](ui/fonts/Inter-OFL.txt).

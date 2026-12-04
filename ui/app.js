const { invoke } = window.__TAURI__.core;

const $ = (sel) => document.querySelector(sel);

// Cria elementos sem innerHTML: nomes de processo e linhas de comando são texto de terceiros.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in el ? (el[k] = v) : el.setAttribute(k, v);
  el.append(...kids.flat().filter((k) => k != null && k !== false));
  return el;
}

// Ícones próprios do dockinha (ui/icons, estilo Clean: grade 24, traço 1,5).
// O traço é compensado pelo tamanho para dar ~1,4px reais na tela: o 2 da grade
// de 24 vira pouco mais de 1px em 14px e borra.
const icon = (name, size = 16) => {
  const stroke = Math.min(2.6, Math.max(2, (1.4 * 24) / size)).toFixed(2);
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_SET[name]}</svg>`;
};
const ICON = {
  browser: icon("external", 14),
  folderOpen: icon("folder-open", 14),
  stop: icon("power", 14),
  copy: icon("copy", 14),
  check: icon("check", 14),
  chevron: icon("chevron-right", 15),
  chevronLeft: icon("chevron-left", 15),
  remove: icon("x", 12),
  close: icon("x", 14),
  folder: icon("folder", 15),
  folderSmall: icon("folder", 14),
  server: icon("server", 15),
  folderPlusBig: icon("folder-plus", 28),
  coffee: icon("coffee", 28),
  historyBig: icon("history", 28),
  star: icon("star", 14),
  starFilled: icon("star-filled", 14),
  starBig: icon("star", 28),
  play: icon("play", 14),
  conflict: icon("badge-alert", 14),
  parent: icon("parent", 14),
  alert: icon("badge-alert", 22),
  circleCheck: icon("badge-check", 22),
};

// Ícones fixos do HTML: <span data-icon="nome" data-size="16">
for (const el of document.querySelectorAll("[data-icon]")) el.outerHTML = icon(el.dataset.icon, +el.dataset.size || 16);

const mine = (p) => p.dev || p.folder != null;
const FILTER = { folder: (p) => p.folder != null, dev: mine, all: () => true };

const EMPTY = {
  folder: "Nenhum projeto das suas pastas está usando uma porta agora.",
  dev: "Nenhum servidor de desenvolvimento rodando agora.",
  all: "Nenhuma porta aberta neste computador.",
};

let folders = JSON.parse(localStorage.folders || "[]");
let tab = localStorage.tab || "dev";
const PAGE = 10; // portas por página em cada card
let pages = {}; // página atual de cada card
let fold = JSON.parse(localStorage.fold || "{}"); // grupos abertos/fechados
let ports = [];
let lanIp = null;
let query = "";
let open = null; // linha com os detalhes abertos
let armed = null; // linha esperando o segundo clique em "Encerrar?"
let copied = null; // linha cujo endereço acabou de ser copiado
let seen = null; // portas da leitura anterior (chave -> porta), para achar o que mudou
let favorites = JSON.parse(localStorage.favorites || "[]"); // pastas de projeto fixadas
let folderProjects = {}; // pasta -> [{ path, name, runner }], lido do disco
let runners = {}; // pasta -> "npm run dev" (ou null), perguntado uma vez ao Rust
let starting = new Set(); // pastas que mandamos iniciar e ainda não abriram porta
let activity = []; // linha do tempo das portas de dev: { at, kind: "open" | "close", port }
let activitySeen = Number(localStorage.activitySeen || 0); // até quando a pessoa já viu
let fresh = new Set(); // portas que acabaram de abrir
let armTimer, toastTimer, drawn;

const key = (p) => `${p.port}-${p.pid}`;
const nameOf = (p) => p.project || p.stack || p.name;
const samePath = (a, b) => !!a && !!b && a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
const isFav = (path) => favorites.some((f) => samePath(f, path));

// Porta padrão de cada framework. Se o projeto subiu logo acima dela e a padrão
// está com outro projeto, é porque ele "pulou" por conflito.
// ponytail: heurística pela porta padrão; um projeto configurado de propósito em
// 3001 com outro na 3000 também cai aqui. Ler a config do projeto se incomodar.
const DEFAULT_PORT = {
  "Next.js": 3000, Nuxt: 3000, Remix: 3000, "Create React App": 3000, Rails: 3000, Vite: 5173, Astro: 4321,
  Angular: 4200, Expo: 8081, Metro: 8081, Storybook: 6006, Django: 8000, FastAPI: 8000, Uvicorn: 8000,
  Laravel: 8000, Flask: 5000,
};
// Processo principal de um auxiliar protegido (ADB, DevTools...): quem o abriu, se
// também segura uma porta; senão, outra porta do mesmo projeto que pode ser encerrada.
function ownerOf(p) {
  if (!p.protected) return null;
  const up = p.parent_port != null && ports.find((q) => q.port === p.parent_port && !q.protected);
  return up || ports.find((q) => q !== p && !q.protected && samePath(q.root, p.root)) || null;
}

let jumpTo = null; // chave da porta para onde "ir até o principal" mandou

// Leva até a porta: troca de aba se ela não aparece na atual, abre o grupo e a
// página certa, abre os detalhes e dá o brilho de "olha aqui".
function goTo(p) {
  if (tab === "activity" || tab === "favorites" || tab === "folder" || !FILTER[tab](p)) tab = localStorage.tab = mine(p) ? "dev" : "all";
  jumpTo = open = key(p);
  fresh.add(jumpTo);
  setTimeout(() => (fresh.delete(key(p)), render()), 2400);
  render();
}

function conflictOf(p) {
  const d = DEFAULT_PORT[p.stack];
  if (!d || p.port <= d || p.port > d + 10) return null;
  const holder = ports.find((q) => q.port === d && !samePath(q.root, p.root));
  return holder ? { port: d, holder } : null;
}
const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop();
const groupOpen = (k) => fold[k] ?? k !== "system"; // "Sistema e serviços" começa fechado

// Avisos somem em 3 s; erros ficam até a pessoa fechar.
// action: { label, onclick } vira um botão dentro do aviso
function toast(text, error, action) {
  const el = $("#toast");
  const close = () => el.classList.remove("on");
  el.className = error ? "error" : "";
  el.replaceChildren(
    ...h(
      "div",
      {},
      h("span", { className: "ticon", innerHTML: error ? ICON.alert : ICON.check }),
      h("span", { className: "ttext", textContent: text }),
      action && h("button", { className: "taction", textContent: action.label, onclick: () => (close(), action.onclick()) }),
      error && h("button", { "aria-label": "Fechar aviso", innerHTML: ICON.close, onclick: close }),
    ).childNodes,
  );
  void el.offsetWidth; // reinicia a animação de entrada
  el.classList.add("on");
  clearTimeout(toastTimer);
  if (!error) toastTimer = setTimeout(close, 3000);
}

const act = (promise) => promise.catch((e) => toast(String(e), true));

// Encerra portas; se o Windows negar, o aviso oferece repetir pedindo permissão (UAC)
// só para elas, sem precisar abrir o dockinha inteiro como administrador.
async function killPorts(list, done, admin = false) {
  const results = await Promise.allSettled(list.map((p) => invoke("kill", { port: p.port, pid: p.pid, admin })));
  setTimeout(refresh, 300);
  const errors = results.map((r, i) => r.status === "rejected" && [String(r.reason), list[i]]).filter(Boolean);
  if (!errors.length) return toast(done);
  const denied = errors.filter(([e]) => e.startsWith("admin|"));
  if (!denied.length) return toast(errors[0][0], true);
  toast(denied[0][0].slice("admin|".length), true, {
    label: "Encerrar como administrador",
    onclick: () => killPorts(denied.map(([, p]) => p), done, true),
  });
}

function memory(bytes) {
  const mb = bytes / 1048576;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1).replace(".", ",")} GB` : `${Math.round(mb)} MB`;
}

function since(started) {
  const min = Math.max(0, Math.floor(Date.now() / 60000 - started / 60));
  if (min < 1) return "menos de um minuto";
  if (min < 60) return `${min} min`;
  if (min < 1440) return `${Math.floor(min / 60)} h ${min % 60} min`;
  const days = Math.floor(min / 1440);
  return days === 1 ? "1 dia" : `${days} dias`;
}

async function refresh() {
  [ports, lanIp] = await Promise.all([invoke("scan", { folders }), invoke("lan_ip")]);
  const now = new Map(ports.map((p) => [key(p), p]));
  if (seen) {
    const added = [...now.keys()].filter((k) => !seen.has(k));
    if (added.length) {
      added.forEach((k) => fresh.add(k));
      setTimeout(() => (added.forEach((k) => fresh.delete(k)), render()), 2400);
    }
    const at = Date.now();
    const events = [
      ...added.map((k) => {
        const c = conflictOf(now.get(k));
        return c ? { at, kind: "conflict", port: now.get(k), conflict: c } : { at, kind: "open", port: now.get(k) };
      }),
      ...[...seen.keys()].filter((k) => !now.has(k)).map((k) => ({ at, kind: "close", port: seen.get(k) })),
    ].filter((e) => mine(e.port));
    activity = [...events, ...activity].slice(0, 100);
    for (const e of events) if (e.kind === "conflict")
      toast(`${nameOf(e.port)} subiu na ${e.port.port}: a ${e.conflict.port} já estava com ${nameOf(e.conflict.holder)}`, true);
    for (const e of events) if (e.kind !== "close") for (const s of starting) if (samePath(s, e.port.root)) starting.delete(s);
  }
  seen = now;
  render();
}

function setTab(next) {
  tab = localStorage.tab = next;
  render();
}

// Relê os projetos das pastas (no início, ao trocar de pasta e ao abrir a janela).
async function loadProjects() {
  for (const folder of folders) {
    const list = await invoke("list_projects", { folder }).catch(() => []);
    for (const p of list) runners[p.path] = p.runner;
    folderProjects[folder] = list;
  }
  drawn = null;
  render();
}

function setFolders(next) {
  folders = next;
  localStorage.folders = JSON.stringify(folders);
  refresh();
  loadProjects();
}

function toggleGroup(k) {
  fold[k] = !groupOpen(k);
  localStorage.fold = JSON.stringify(fold);
  render();
}

async function addFolder() {
  const path = await invoke("pick_folder");
  if (!path) return;
  tab = localStorage.tab = "folder";
  setFolders(folders.includes(path) ? folders : [...folders, path]);
}

async function kill(p) {
  if (armed !== key(p)) {
    armed = key(p);
    clearTimeout(armTimer);
    armTimer = setTimeout(() => ((armed = null), render()), 3000);
    return render();
  }
  armed = null;
  await killPorts([p], `Porta ${p.port} encerrada`);
}

function toggleFav(path) {
  const was = isFav(path);
  favorites = was ? favorites.filter((f) => !samePath(f, path)) : [...favorites, path];
  localStorage.favorites = JSON.stringify(favorites);
  toast(was ? `${baseName(path)} saiu dos favoritos` : `${baseName(path)} está nos favoritos`);
  render();
}

async function addFavorite() {
  const path = await invoke("pick_folder");
  if (path && !isFav(path)) toggleFav(path);
}

async function startProject(path) {
  starting.add(path);
  render();
  try {
    toast(`Iniciando ${baseName(path)} com ${await invoke("start_project", { path })}`);
  } catch (e) {
    starting.delete(path);
    toast(String(e), true);
  }
  // se nenhuma porta abrir em 1 min, para de mostrar "Iniciando…"
  setTimeout(() => (starting.delete(path), render()), 60000);
}

// Encerra todas as portas do projeto; o primeiro clique só arma.
async function killProject(path, live) {
  const k = `fav:${path}`;
  if (armed !== k) {
    armed = k;
    clearTimeout(armTimer);
    armTimer = setTimeout(() => ((armed = null), render()), 3000);
    return render();
  }
  armed = null;
  const closable = live.filter((p) => !p.protected);
  await killPorts(closable, `${baseName(path)} encerrado`);
}

// copia e marca o botão (id) com um check por 1,5 s
async function copy(text, id) {
  await act(navigator.clipboard.writeText(text));
  copied = id;
  render();
  setTimeout(() => ((copied = null), render()), 1500);
}

// Destaca o trecho buscado sem montar HTML com texto de terceiros.
function marked(text) {
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) return [text];
  return [text.slice(0, i), h("mark", { textContent: text.slice(i, i + query.length) }), text.slice(i + query.length)];
}

function row(p) {
  const k = key(p);
  const isOpen = open === k;
  const isArmed = armed === k;
  const title = p.project || p.stack || p.name;
  const sub = [p.stack, p.name].find((s) => s && s !== title) || `PID ${p.pid}`;
  const conflict = conflictOf(p);
  const owner = ownerOf(p);

  const main = h(
    "button",
    {
      className: "main",
      "data-id": `${k}:main`,
      "aria-expanded": isOpen,
      onclick: () => ((open = isOpen ? null : k), render()),
    },
    h("span", { className: "port" }, marked(String(p.port))),
    h(
      "span",
      { className: "who" },
      h("span", { className: "title" }, marked(title)),
      conflict &&
        h("span", {
          className: "conflict",
          "data-tip": `A ${conflict.port} já estava com ${nameOf(conflict.holder)}, então subiu na ${p.port}`,
          innerHTML: ICON.conflict,
        }),
      h("span", { className: "sub" }, marked(sub)),
    ),
  );
  // a coluna "Rede" vira as ações no hover/foco
  const net = h("span", { className: p.exposed ? "net on" : "net", textContent: p.exposed ? "Na rede" : "Só local" });

  const button = (id, label, html, onclick, className = "") =>
    h("button", { className, "data-id": `${k}:${id}`, "data-tip": label, "aria-label": label, innerHTML: html, onclick });
  const off = (label, html) => h("button", { "aria-disabled": "true", "data-tip": label, "aria-label": label, innerHTML: html });

  const actions = h(
    "div",
    { className: "actions" },
    isArmed
      ? button("kill", `Confirmar: encerrar a porta ${p.port}`, "Encerrar?", () => kill(p), "armed")
      : [
          button("browser", `Abrir localhost:${p.port} no navegador`, ICON.browser, () =>
            act(invoke("open_browser", { port: p.port })),
          ),
          p.root
            ? button("folder", "Abrir a pasta do projeto", ICON.folderOpen, () =>
                act(invoke("open_folder", { path: p.root })),
              )
            : off("Sem pasta de projeto", ICON.folderOpen),
          p.protected && owner
            ? button("owner", `${p.protected}
Ir até o processo principal (:${owner.port} · ${nameOf(owner)})`, ICON.parent, () => goTo(owner), "owner")
            : p.protected
            ? off(p.protected, ICON.stop)
            : button("kill", `Encerrar a porta ${p.port}`, ICON.stop, () => kill(p)),
        ],
  );

  // detalhes: três números em blocos e, embaixo, linhas com uma ação cada
  const tile = (label, value) =>
    h("div", { className: "tile" }, h("span", { textContent: label }), h("b", { textContent: value || "—" }));
  const copyBtn = (field, text, label) => {
    const id = `${k}:${field}`;
    const done = copied === id;
    return h("button", {
      className: done ? "copy done" : "copy",
      "data-id": id,
      "aria-label": label,
      "data-tip": done ? "Copiado" : label,
      innerHTML: done ? ICON.check : ICON.copy,
      onclick: () => copy(text, id),
    });
  };
  const line = (label, value, action, mono = true) =>
    h(
      "div",
      { className: "fact" },
      h("span", { className: "flabel", textContent: label }),
      h("span", { className: mono ? "fvalue mono" : "fvalue", "data-tip": value, textContent: value }),
      action || h("span"),
    );
  const remote = p.exposed && lanIp ? `${lanIp}:${p.port}` : null;

  const details = h(
    "div",
    { className: "details" },
    h(
      "div",
      { className: "tiles" },
      tile("Memória", p.memory && memory(p.memory)),
      tile("Rodando", p.started && since(p.started)),
      tile("PID", String(p.pid)),
    ),
    h(
      "div",
      { className: "facts" },
      line("Endereço", `localhost:${p.port}`, copyBtn("url", `http://localhost:${p.port}`, "Copiar endereço")),
      line(
        "Rede",
        remote || (p.exposed ? "Visível na rede" : "Só neste computador"),
        remote && copyBtn("lan", `http://${remote}`, "Copiar endereço na rede"),
        !!remote,
      ),
      p.protected &&
        line(
          "Proteção",
          p.protected,
          owner
            ? h("button", {
                className: "free-btn go",
                "data-id": `${k}:owner`,
                "data-tip": `Abrir o processo principal (${nameOf(owner)}) para ver se pode encerrar`,
                textContent: `Ir para :${owner.port}`,
                onclick: () => goTo(owner),
              })
            : h("span", { className: "shield", innerHTML: ICON.conflict }),
          false,
        ),
      p.root &&
        line(
          "Pasta",
          p.root,
          h(
            "span",
            { className: "fbtns" },
            h("button", {
              className: isFav(p.root) ? "copy done" : "copy",
              "data-id": `${k}:fav`,
              "aria-label": isFav(p.root) ? "Tirar dos favoritos" : "Fixar nos favoritos",
              "data-tip": isFav(p.root) ? "Tirar dos favoritos" : "Fixar nos favoritos",
              innerHTML: isFav(p.root) ? ICON.starFilled : ICON.star,
              onclick: () => toggleFav(p.root),
            }),
            h("button", {
              className: "copy",
              "data-id": `${k}:dir`,
              "aria-label": "Abrir a pasta",
              "data-tip": "Abrir a pasta",
              innerHTML: ICON.folderSmall,
              onclick: () => act(invoke("open_folder", { path: p.root })),
            }),
          ),
        ),
      conflict &&
        !conflict.holder.protected &&
        line(
          "Conflito",
          `A ${conflict.port} está com ${nameOf(conflict.holder)}`,
          h("button", {
            className: armed === key(conflict.holder) ? "free-btn armed" : "free-btn",
            "data-id": `${k}:free`,
            "data-tip": `Encerrar ${nameOf(conflict.holder)} e liberar a ${conflict.port}`,
            textContent: armed === key(conflict.holder) ? "Confirmar?" : `Liberar ${conflict.port}`,
            onclick: () => kill(conflict.holder),
          }),
          false,
        ),
      p.cmd && line("Comando", p.cmd, copyBtn("cmd", p.cmd, "Copiar comando")),
    ),
  );

  return h(
    "article",
    { className: ["row", (isOpen || isArmed) && "on", fresh.has(k) && "fresh"].filter(Boolean).join(" ") },
    h("div", { className: "head" }, main, h("div", { className: "side" }, net, actions)),
    isOpen && details,
  );
}

// Card recolhível: cabeçalho e, dentro dele, as portas (sem cards próprios).
function card(id, { name, path = "", meta = "", item = row }, items) {
  if (!items.length) return [];
  const target = jumpTo ? items.findIndex((p) => key(p) === jumpTo) : -1;
  if (target >= 0) {
    if (name && !groupOpen(id)) fold[id] = true;
    pages[id] = Math.floor(target / PAGE);
  }
  const isOpen = !name || groupOpen(id);
  const pageCount = Math.ceil(items.length / PAGE);
  const page = Math.min(pages[id] ?? 0, pageCount - 1); // o grupo pode ter encolhido
  return h(
    "section",
    { className: "card" },
    name &&
      h(
        "button",
        { className: "ghead", "data-id": `g:${id}`, "aria-expanded": isOpen, onclick: () => toggleGroup(id) },
        h("span", { className: "chev", innerHTML: ICON.chevron }),
        h("span", { className: "gname", textContent: name }),
        h("span", { className: "gpath", textContent: path, "data-tip": path }),
        meta && h("span", { className: "gmeta", textContent: meta }),
        h("span", { className: "gcount", textContent: items.length, "data-tip": `${items.length} ${items.length === 1 ? "porta" : "portas"} no grupo` }),
      ),
    isOpen &&
      h(
        "div",
        { className: "rows" },
        item === row &&
          h("div", { className: "cols", "aria-hidden": "true" }, h("span", { textContent: "Porta" }), h("span", { textContent: "Projeto" }), h("span", { textContent: "Rede" })),
        items.slice(page * PAGE, (page + 1) * PAGE).map(item),
        pageCount > 1 &&
          h(
            "div",
            { className: "pager" },
            h("span", {
              textContent: `${page * PAGE + 1}–${Math.min((page + 1) * PAGE, items.length)} de ${items.length}`,
            }),
            h(
              "div",
              { className: "pbtns" },
              h("button", {
                "data-id": `pg:${id}:prev`,
                "aria-label": "Página anterior",
                innerHTML: ICON.chevronLeft,
                disabled: page === 0,
                onclick: () => setPage(id, page - 1),
              }),
              h("span", { className: "pnum", textContent: `${page + 1} / ${pageCount}` }),
              h("button", {
                "data-id": `pg:${id}:next`,
                "aria-label": "Próxima página",
                innerHTML: ICON.chevron,
                disabled: page === pageCount - 1,
                onclick: () => setPage(id, page + 1),
              }),
            ),
          ),
      ),
  );
}

function setPage(id, n) {
  pages[id] = n;
  open = null;
  render();
}

function empty(icon, title, text, ...buttons) {
  return h(
    "div",
    { className: "empty" },
    icon && h("span", { className: "badge", innerHTML: icon }),
    h("div", {}, h("p", { className: "etitle", textContent: title }), h("p", { textContent: text })),
    ...buttons,
  );
}

function activityList() {
  if (tab === "activity" && activity[0] && activity[0].at > activitySeen) {
    activitySeen = activity[0].at;
    localStorage.activitySeen = activitySeen;
  }
  if (!activity.length)
    return [empty(ICON.historyBig, "Nada mudou ainda", "Quando um servidor de desenvolvimento abrir ou fechar uma porta, aparece aqui.")];
  const time = (t) => new Date(t).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return [
    h(
      "section",
      { className: "card" },
      h(
        "div",
        { className: "rows" },
        activity.map(({ at, kind, port: p, conflict }) =>
          h(
            "div",
            { className: "event" },
            h("span", { className: "etime", textContent: time(at) }),
            h("span", { className: `edot ${kind}` }),
            h(
              "span",
              {
                className: "etext",
                "data-tip": `${nameOf(p)} ${kind === "close" ? "fechou" : "abriu"} a porta ${p.port}` +
                  (kind === "conflict" ? `, porque a ${conflict.port} estava com ${nameOf(conflict.holder)}` : ""),
              },
              h("b", { textContent: p.project || p.stack || p.name }),
              ` ${kind === "close" ? "fechou" : "abriu"} a porta `,
              h("b", { className: "eport", textContent: p.port }),
              kind === "conflict" && ` (a ${conflict.port} estava com ${nameOf(conflict.holder)})`,
            ),
            kind !== "close" &&
              ports.some((q) => key(q) === key(p)) &&
              h("button", {
                className: "elink",
                "data-tip": `Abrir localhost:${p.port}`,
                "aria-label": `Abrir localhost:${p.port} no navegador`,
                innerHTML: ICON.browser,
                onclick: () => act(invoke("open_browser", { port: p.port })),
              }),
          ),
        ),
      ),
    ),
  ];
}

// Linha de um projeto: status, portas ou comando, e iniciar/encerrar/pasta/favorito.
// portas auxiliares (ADB, DevTools) não contam como o projeto estar no ar
const liveOf = (path) => ports.filter((p) => samePath(p.root, path) && !p.protected);

function projectRow(path) {
  const live = liveOf(path);
  const on = live.length > 0;
  const isStarting = !on && starting.has(path);
  const k = `fav:${path}`;
  const btn = (id, label, html, onclick, className = "") =>
    h("button", { className, "data-id": `${k}:${id}`, "data-tip": label, "aria-label": label, innerHTML: html, onclick });
  const off = (label, html) => h("button", { "aria-disabled": "true", "data-tip": label, "aria-label": label, innerHTML: html });
  return h(
    "div",
    { className: armed === k ? "fav on" : "fav" },
    h("span", { className: on ? "fdot on" : isStarting ? "fdot wait" : "fdot" }),
    h(
      "span",
      { className: "who col" },
      h("span", { className: "title", textContent: baseName(path), "data-tip": path }),
      h("span", {
        className: "sub",
        textContent: on ? live.map((p) => `:${p.port}`).join("  ") : isStarting ? "Iniciando…" : runners[path] ? `Parado · ${runners[path]}` : runners[path] === null ? "Parado · sem comando de início" : "Parado",
      }),
    ),
    h(
      "div",
      { className: "actions show" },
      armed === k
        ? btn("kill", `Confirmar: encerrar ${baseName(path)}`, "Encerrar?", () => killProject(path, live), "armed")
        : [
            on
              ? btn("browser", `Abrir localhost:${live[0].port}`, ICON.browser, () => act(invoke("open_browser", { port: live[0].port })))
              : runners[path] && !isStarting
                ? btn("start", `Iniciar (${runners[path]})`, ICON.play, () => startProject(path))
                : off(isStarting ? "Iniciando…" : "Não achei como iniciar esse projeto", ICON.play),
            !on
              ? off("Não está rodando", ICON.stop)
              : live.every((p) => p.protected)
                ? off(live[0].protected, ICON.stop)
                : btn("kill", `Encerrar ${baseName(path)}`, ICON.stop, () => killProject(path, live)),
            btn("folder", "Abrir a pasta", ICON.folderOpen, () => act(invoke("open_folder", { path }))),
            isFav(path)
            ? btn("unfav", "Tirar dos favoritos", ICON.starFilled, () => toggleFav(path))
            : btn("fav", "Fixar nos favoritos", ICON.star, () => toggleFav(path)),
          ],
    ),
  );
}

function favoritesList() {
  if (!favorites.length)
    return [
      empty(ICON.starBig, "Nenhum favorito ainda", "Fixe os projetos que você mais usa para ver se estão no ar e iniciar com um clique.",
        h("button", { className: "fill", "data-id": "addfav", textContent: "Adicionar projeto", onclick: addFavorite })),
    ];
  // pergunta ao Rust, uma vez por pasta, qual comando sobe o projeto
  for (const f of favorites)
    if (!(f in runners)) {
      runners[f] = undefined;
      invoke("project_runner", { path: f }).then((r) => ((runners[f] = r), (drawn = null), render()));
    }

  return [
    h("section", { className: "card" }, h("div", { className: "rows" }, favorites.map(projectRow))),
    h("button", { className: "addfav", "data-id": "addfav", innerHTML: `${ICON.star}Adicionar projeto`, onclick: addFavorite }),
  ];
}

function folderList() {
  if (!folders.length)
    return [
      empty(ICON.folderPlusBig, "Nenhuma pasta ainda", "Escolha a pasta onde ficam seus projetos para ver quais estão rodando e iniciar os parados.",
        h("button", { className: "fill", "data-id": "pick", textContent: "Escolher pasta", onclick: addFolder })),
    ];
  const running = (path) => liveOf(path).length > 0;
  const cards = folders.flatMap((folder) => {
    const projects = folderProjects[folder] || [];
    const paths = projects.map((p) => p.path).sort((a, b) => running(b) - running(a));
    const on = paths.filter(running).length;
    const loose = ports.filter((p) => p.folder === folder && !paths.some((x) => samePath(x, p.root)));
    return [
      card(`f:${folder}`, { name: baseName(folder), path: folder, meta: on ? `${on} no ar` : "", item: projectRow }, paths),
      card(`fo:${folder}`, { name: `Outras portas em ${baseName(folder)}` }, loose),
    ].flat();
  });
  return cards.length
    ? cards
    : [empty(ICON.coffee, "Nenhum projeto encontrado", "Não achei projetos (package.json, Cargo.toml, .git…) nas suas pastas.")];
}

function list() {
  if (tab === "activity") return activityList();
  if (tab === "favorites") return favoritesList();
  if (tab === "folder") return folderList();
  const shown = ports.filter(FILTER[tab]);
  if (!shown.length) {
    const noFolder = tab === "folder" && !folders.length;
    const dev = ports.filter(mine).length;
    return [
      noFolder
        ? empty(ICON.folderPlusBig, "Nenhuma pasta ainda", "Escolha a pasta onde ficam seus projetos para ver as portas que eles abriram.",
            h("button", { className: "fill", "data-id": "pick", textContent: "Escolher pasta", onclick: addFolder }))
        : empty(ICON.coffee, "Tudo calmo por aqui", EMPTY[tab],
            tab === "folder" && dev > 0 &&
              h("button", { className: "ghost", "data-id": "godev", textContent: `Ver aba Dev (${dev})`, onclick: () => setTab("dev") })),
    ];
  }
  if (tab === "dev") return [card("dev", {}, shown)];
  // Tudo: os seus em cima, o que é do sistema recolhido embaixo
  const system = shown.filter((p) => !mine(p));
  const onNetwork = system.filter((p) => p.exposed).length;
  return [
    card("yours", { name: "Seus projetos" }, shown.filter(mine)),
    card("system", { name: "Sistema e serviços", meta: onNetwork ? `${onNetwork} na rede` : "" }, system),
  ].flat();
}

function render() {
  if (!$("#palette").hidden) renderPalette();
  // A cada leitura só a memória muda; redesenhar à toa derrubaria foco e hover.
  const quiet = ports.map((p) => (open === key(p) ? p : { ...p, memory: 0 }));
  const state = JSON.stringify([tab, folders, folderProjects, fold, pages, query, open, armed, copied, [...fresh], lanIp, activity.length, activitySeen, favorites, [...starting], quiet]);
  if (state === drawn) return;
  drawn = state;
  const focused = document.activeElement?.dataset.id;

  for (const btn of document.querySelectorAll("nav button")) {
    btn.ariaSelected = btn.dataset.tab === tab;
    if (btn.dataset.tab === "favorites") {
      const on = favorites.filter((f) => liveOf(f).length > 0).length;
      btn.dataset.tip = favorites.length ? `Favoritos · ${on} de ${favorites.length} no ar` : "Favoritos";
      continue;
    }
    if (btn.dataset.tab === "activity") {
      const unseen = activity.filter((e) => e.at > activitySeen).length;
      btn.classList.toggle("badge", unseen > 0 && tab !== "activity");
      btn.dataset.tip = unseen && tab !== "activity" ? `Atividade · ${unseen} ${unseen === 1 ? "novidade" : "novidades"}` : "Atividade";
      continue;
    }
    const n = ports.filter(FILTER[btn.dataset.tab]).length;
    btn.dataset.tip = `${btn.ariaLabel} · ${n} ${n === 1 ? "porta" : "portas"}`;
  }

  $("#list").replaceChildren(...list().filter(Boolean));

  $("#folders").hidden = !folders.length;
  $("#folders").replaceChildren(
    ...folders.map((path) =>
      h(
        "span",
        { className: "chip", "data-tip": path },
        h("span", { innerHTML: ICON.folderSmall }).firstChild,
        h("span", { textContent: baseName(path) }),
        h("button", {
          "data-id": `rm:${path}`,
          "aria-label": `Parar de acompanhar ${path}`,
          innerHTML: ICON.remove,
          onclick: () => setFolders(folders.filter((f) => f !== path)),
        }),
      ),
    ),
  );

  if (focused) document.querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus();
  if (jumpTo) {
    const el = document.querySelector(`[data-id="${CSS.escape(jumpTo)}:main"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    el?.focus({ preventScroll: true });
    jumpTo = null;
  }
}

for (const btn of document.querySelectorAll("nav button")) btn.onclick = () => setTab(btn.dataset.tab);

// Paleta de busca: abre com "/", Ctrl+K, clique no campo ou Ctrl+Alt+P de qualquer lugar.

let sel = 0; // resultado selecionado

function paletteHits() {
  const q = query.toLowerCase();
  if (!q) return ports.filter(mine).sort((a, b) => a.port - b.port);
  const hits = ports.filter((p) =>
    [String(p.port), p.project, p.stack, p.name].some((s) => s && s.toLowerCase().includes(q)),
  );
  // porta exata, porta que começa com o número, o resto
  const rank = (p) => (String(p.port) === query ? 0 : String(p.port).startsWith(query) ? 1 : 2);
  return hits.sort((a, b) => rank(a) - rank(b) || a.port - b.port);
}

function renderPalette() {
  const hits = paletteHits();
  sel = Math.min(sel, Math.max(0, hits.length - 1));
  const n = Number(query);
  const free =
    /^\d{1,5}$/.test(query) && n >= 1 && n <= 65535 && !ports.some((p) => p.port === n) &&
    h(
      "div",
      { className: "free" },
      h("span", { innerHTML: ICON.circleCheck }).firstChild,
      h("div", {}, h("b", { textContent: `A porta ${n} está livre` }), h("span", { textContent: "Nenhum programa está usando ela agora." })),
    );
  $("#presults").replaceChildren(
    ...[
      free,
      !query && hits.length > 0 && h("div", { className: "plabel", textContent: "Portas de desenvolvimento" }),
      ...hits.map((p, i) => {
        const title = p.project || p.stack || p.name;
        return h(
          "div",
          {
            className: ["pitem", i === sel && "sel", armed === key(p) && "armed"].filter(Boolean).join(" "),
            role: "option",
            "aria-selected": i === sel,
            id: `pi-${i}`,
            onmousemove: () => sel !== i && ((sel = i), renderPalette()),
            onclick: () => act(invoke("open_browser", { port: p.port })),
          },
          h("span", { className: "port" }, marked(String(p.port))),
          h(
            "span",
            { className: "who" },
            h("span", { className: "title" }, marked(title)),
            p.stack && p.stack !== title && h("span", { className: "sub" }, marked(p.stack)),
          ),
          armed === key(p)
            ? h(
                "span",
                { className: "pwarn" },
                "Encerrar?",
                h("kbd", { textContent: "Ctrl" }),
                h("kbd", { textContent: "⌫" }),
              )
            : h("span", { className: p.exposed ? "net on" : "net", textContent: p.exposed ? "Na rede" : "Só local" }),
        );
      }),
      !hits.length && !free && h("div", { className: "pnone", textContent: `Nada com "${query}".` }),
    ].filter(Boolean),
  );
  $("#pq").setAttribute("aria-activedescendant", hits.length ? `pi-${sel}` : "");
  $(`#pi-${sel}`)?.scrollIntoView({ block: "nearest" });
}

function openPalette() {
  $("#palette").hidden = false;
  $("#pq").value = query = "";
  sel = 0;
  renderPalette();
  $("#pq").focus();
}

function closePalette() {
  $("#palette").hidden = true;
  query = "";
  render();
}

$("#open-palette").onclick = openPalette;
$("#add-folder").onclick = addFolder;
$("#palette").onclick = (e) => e.target.id === "palette" && closePalette();
$("#pq").addEventListener("input", (e) => {
  query = e.target.value.trim().replace(/^:/, ""); // ":3000" também vale
  sel = 0;
  renderPalette();
});

$("#pq").addEventListener("keydown", (e) => {
  const hits = paletteHits();
  const p = hits[sel];
  const move = (d) => {
    e.preventDefault();
    sel = (sel + d + hits.length) % hits.length;
    renderPalette();
  };
  if (e.key === "ArrowDown" && hits.length) move(1);
  else if (e.key === "ArrowUp" && hits.length) move(-1);
  else if (e.key === "Enter" && p) act(invoke("open_browser", { port: p.port }));
  else if (e.ctrlKey && e.key.toLowerCase() === "o" && p) {
    e.preventDefault();
    p.root ? act(invoke("open_folder", { path: p.root })) : toast("Essa porta não tem pasta de projeto.");
  } else if (e.ctrlKey && e.key === "Backspace" && p) {
    if (p.protected) return toast(p.protected), e.preventDefault();
    e.preventDefault();
    kill(p);
  }
});

addEventListener("keydown", (e) => {
  const inPalette = !$("#palette").hidden;
  if (e.key === "Escape") {
    e.preventDefault();
    inPalette ? closePalette() : window.__TAURI__.window.getCurrentWindow().hide();
  } else if (!inPalette && (e.key === "/" || e.code === "Slash" || (e.ctrlKey && e.key.toLowerCase() === "k"))) {
    e.preventDefault();
    openPalette();
  }
});

window.__TAURI__.event.listen("palette", openPalette);

addEventListener("contextmenu", (e) => e.preventDefault());
addEventListener("focus", () => (refresh(), loadProjects()));
// Aberta: lê a cada 2 s. Fechada: a cada 5 s, só para a Atividade não perder nada.
// ponytail: leitura em segundo plano pelo webview; mover para uma thread em Rust se pesar.
setInterval(() => document.hasFocus() && refresh(), 2000);
setInterval(() => !document.hasFocus() && refresh(), 5000);
refresh();
loadProjects();

// Tooltip do projeto: um balão só, posicionado na hora para não ser cortado
// pelos cards nem sair da janela. Vale para qualquer elemento com data-tip.
const tip = h("div", { id: "tip", role: "tooltip" });
document.body.append(tip);
let tipFor = null;
let tipTimer;

function showTip(el) {
  if (el === tipFor || !el.dataset.tip) return;
  hideTip();
  tipFor = el;
  tipTimer = setTimeout(() => {
    if (!el.isConnected) return;
    tip.textContent = el.dataset.tip;
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const gap = 8;
    let side, x, y;
    if (el.closest("aside")) {
      side = "right";
      x = r.right + gap;
      y = r.top + r.height / 2 - t.height / 2;
    } else {
      side = r.top - t.height - gap >= 4 ? "top" : "bottom";
      x = r.left + r.width / 2 - t.width / 2;
      y = side === "top" ? r.top - t.height - gap : r.bottom + gap;
    }
    x = Math.max(6, Math.min(x, innerWidth - t.width - 6));
    tip.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
    tip.dataset.side = side;
    tip.classList.add("on");
  }, 250);
}

function hideTip() {
  clearTimeout(tipTimer);
  tipFor = null;
  tip.classList.remove("on");
}

document.addEventListener("pointerover", (e) => {
  const el = e.target.closest?.("[data-tip]");
  el ? showTip(el) : hideTip();
});
document.addEventListener("focusin", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el?.matches(":focus-visible")) showTip(el);
});
document.addEventListener("focusout", hideTip);
document.addEventListener("pointerdown", hideTip);
document.addEventListener("scroll", hideTip, true);
document.addEventListener("pointerleave", hideTip);

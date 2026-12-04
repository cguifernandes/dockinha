#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ports;
mod runner;

use std::{
    path::Path,
    sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    time::{SystemTime, UNIX_EPOCH},
};

use tauri::{
    AppHandle, Emitter, Manager, image::Image, PhysicalPosition, State, WebviewWindow, WindowEvent,
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// Atalho de qualquer lugar do Windows: abre o dockinha já na busca.
const HOTKEY: (Modifiers, Code) = (Modifiers::CONTROL.union(Modifiers::ALT), Code::KeyP);

#[derive(Default)]
struct Ui {
    /// o seletor de pasta tira o foco da janela; não é para ela sumir nessa hora
    picking: AtomicBool,
    /// quando a janela se escondeu por perder o foco (ms)
    hidden_at: AtomicU64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Mostra a janela logo acima de `at` (o clique na bandeja), sem sair da área
/// útil do monitor. Sem `at`, no canto inferior direito do monitor principal.
fn show(app: &AppHandle, at: Option<PhysicalPosition<f64>>) {
    let Some(win) = app.get_webview_window("main") else { return };
    let monitor = match at {
        Some(p) => app.monitor_from_point(p.x, p.y),
        None => app.primary_monitor(),
    };
    if let (Ok(Some(monitor)), Ok(size)) = (monitor, win.outer_size()) {
        let area = monitor.work_area();
        let gap = (12.0 * monitor.scale_factor()) as i32;
        let (w, h) = (size.width as i32, size.height as i32);
        let (left, top) = (area.position.x + gap, area.position.y + gap);
        let right = (area.position.x + area.size.width as i32 - w - gap).max(left);
        let bottom = (area.position.y + area.size.height as i32 - h - gap).max(top);
        let (x, y) = at.map_or((right, bottom), |p| (p.x as i32 - w / 2, p.y as i32 - h));
        let _ = win.set_position(PhysicalPosition::new(x.clamp(left, right), y.clamp(top, bottom)));
    }
    let _ = win.show();
    let _ = win.set_focus();
}

#[tauri::command(async)]
fn scan(folders: Vec<String>) -> Vec<ports::PortInfo> {
    ports::scan(&folders)
}

#[tauri::command(async)]
fn project_runner(path: String) -> Option<String> {
    runner::detect(Path::new(&path)).map(|r| r.label)
}

#[tauri::command(async)]
fn list_projects(folder: String) -> Vec<runner::Project> {
    runner::projects(Path::new(&folder))
}

#[tauri::command(async)]
fn start_project(path: String) -> Result<String, String> {
    runner::start(Path::new(&path))
}

#[tauri::command(async)]
fn lan_ip() -> Option<String> {
    ports::lan_ip()
}

#[tauri::command(async)]
fn kill(port: u16, pid: u32, admin: Option<bool>) -> Result<(), String> {
    ports::kill(port, pid, admin.unwrap_or(false))
}

#[tauri::command(async)]
fn open_folder(path: String) -> Result<(), String> {
    // só pastas: `open` em um arquivo qualquer poderia executá-lo
    if !Path::new(&path).is_dir() {
        return Err("Essa pasta não existe mais.".into());
    }
    open::that_detached(path).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn open_browser(port: u16) -> Result<(), String> {
    open::that_detached(format!("http://localhost:{port}")).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn pick_folder(app: AppHandle, win: WebviewWindow, ui: State<'_, Ui>) -> Option<String> {
    ui.picking.store(true, Relaxed);
    let picked = app.dialog().file().set_parent(&win).blocking_pick_folder();
    ui.picking.store(false, Relaxed);
    let _ = win.set_focus();
    Some(picked?.into_path().ok()?.to_string_lossy().into_owned())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app, None)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        show(app, None);
                        let _ = app.emit("palette", ());
                    }
                })
                .build(),
        )
        .manage(Ui::default())
        .invoke_handler(tauri::generate_handler![scan, lan_ip, project_runner, list_projects, start_project, kill, open_folder, open_browser, pick_folder])
        .setup(|app| {
            let open = MenuItem::with_id(app, "open", "Abrir", true, None::<&str>)?;
            let autostart = app.autolaunch().is_enabled().unwrap_or(false);
            let boot = CheckMenuItem::with_id(app, "boot", "Iniciar com o Windows", true, autostart, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Sair", true, None::<&str>)?;
            // ocupado por outro programa? o app segue funcionando sem o atalho
            let _ = app.global_shortcut().register(Shortcut::new(Some(HOTKEY.0), HOTKEY.1));
            TrayIconBuilder::new()
                // embutido com include_bytes: muda o PNG, muda o ícone, sem cache de build
                .icon(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
                .tooltip("dockinha")
                .menu(&Menu::with_items(app, &[&open, &boot, &quit])?)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show(app, app.cursor_position().ok()),
                    "boot" => {
                        let launcher = app.autolaunch();
                        let _ = match launcher.is_enabled() {
                            Ok(true) => launcher.disable(),
                            _ => launcher.enable(),
                        };
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // passar o mouse mostra quantas portas de dev estão abertas agora
                    if let TrayIconEvent::Enter { .. } = event {
                        let tray = tray.clone();
                        std::thread::spawn(move || {
                            let n = ports::scan(&[]).iter().filter(|p| p.is_dev()).count();
                            let text = match n {
                                0 => "dockinha: nenhuma porta de dev aberta".into(),
                                1 => "dockinha: 1 porta de dev aberta".into(),
                                n => format!("dockinha: {n} portas de dev abertas"),
                            };
                            let _ = tray.set_tooltip(Some(text));
                        });
                        return;
                    }
                    let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        position,
                        ..
                    } = event
                    else {
                        return;
                    };
                    // Clicar no ícone com a janela aberta tira o foco dela (e ela
                    // some) antes deste evento chegar: aí o clique é só "fechar".
                    let app = tray.app_handle();
                    if now_ms() - app.state::<Ui>().hidden_at.load(Relaxed) > 300 {
                        show(app, Some(position));
                    }
                })
                .build(app)?;
            show(app.handle(), None);
            Ok(())
        })
        .on_window_event(|win, event| match event {
            WindowEvent::Focused(false) => {
                let ui = win.state::<Ui>();
                if !ui.picking.load(Relaxed) {
                    ui.hidden_at.store(now_ms(), Relaxed);
                    let _ = win.hide();
                }
            }
            // Alt+F4 esconde em vez de encerrar o app; sair é pelo menu da bandeja
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = win.hide();
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o dockinha");
}

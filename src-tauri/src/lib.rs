mod agent_log;
mod cancel;
mod clickhouse;
mod client_cert;
mod executable;
mod kafka;
mod mcp;
mod meta;
mod model;
mod postgres;
mod psql;
mod psql_format;
mod secrets;
mod sql_split;
mod storage;
mod test_connection;
mod updater;

use cancel::{Registry, Runs};
use model::{ConnectionParams, DbType, QueryResult, StatementOutcome, TestReport};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_ROW_LIMIT: usize = 1_000_000;

#[tauri::command]
async fn execute_query(
    runs: State<'_, Runs>,
    connection: ConnectionParams,
    statements: Vec<String>,
    row_limit: usize,
    run_id: Option<String>,
) -> Result<QueryResult, String> {
    let row_limit = row_limit.clamp(1, MAX_ROW_LIMIT);
    // Registered before anything else (even the password lookup or connect) so Abort always works.
    let run = runs.start(run_id);
    let guard = run.registry().begin();
    let password = blocking_password(&connection.id).await?;

    match connection.db_type {
        DbType::Postgres => postgres::execute(&connection, &password, &statements, row_limit, &guard).await,
        DbType::Clickhouse => clickhouse::execute(&connection, &password, &statements, row_limit, &guard).await,
        DbType::Kafka => {
            let mut outcomes = kafka::execute_script(&connection, &password, &statements, row_limit, &guard).await?;
            match outcomes.pop() {
                Some(outcome) => match (outcome.result, outcome.error) {
                    (Some(result), _) => Ok(result),
                    (_, Some(error)) => Err(error.message),
                    _ => Err("Nothing to run".to_string()),
                },
                None => Err("Nothing to run".to_string()),
            }
        }
    }
}

/// Runs a script statement by statement in one session and returns every statement's result.
/// Several scripts (one per query tab) can run at once; run_id is what cancel_query stops.
#[tauri::command]
async fn execute_script(
    runs: State<'_, Runs>,
    connection: ConnectionParams,
    statements: Vec<String>,
    row_limit: usize,
    background: Option<bool>,
    run_id: Option<String>,
) -> Result<Vec<StatementOutcome>, String> {
    let row_limit = row_limit.clamp(1, MAX_ROW_LIMIT);
    // Background work (schema loading) is not registered, so Abort never stops it.
    let own_registry = Registry::default();
    let run = (background != Some(true)).then(|| runs.start(run_id));
    let guard = match &run {
        Some(run) => run.registry().begin(),
        None => own_registry.begin(),
    };
    let password = blocking_password(&connection.id).await?;

    match connection.db_type {
        DbType::Postgres => postgres::execute_script(&connection, &password, &statements, row_limit, &guard).await,
        DbType::Clickhouse => clickhouse::execute_script(&connection, &password, &statements, row_limit, &guard).await,
        DbType::Kafka => kafka::execute_script(&connection, &password, &statements, row_limit, &guard).await,
    }
}

/// Step-by-step connection check for the connection form and the tab menu.
#[tauri::command]
async fn test_connection(connection: ConnectionParams, password: Option<String>) -> Result<TestReport, String> {
    // Not cancellable with Abort, and it must not take over the slot of a query that is running.
    let own_registry = Registry::default();
    let guard = own_registry.begin();
    // The form tests what is typed, before it is saved: an explicit password wins over the keychain.
    let password = match password {
        Some(p) if !p.is_empty() => p,
        _ => blocking_password(&connection.id).await?,
    };
    Ok(test_connection::run(&connection, &password, &guard).await)
}

/// "Renew now" in Settings: runs the certificate renewal command and returns how long the default client
/// certificate is valid now (None when no default certificate is set).
#[tauri::command]
async fn renew_certificates(command: String, root: String, cert: String, key: String) -> Result<Option<String>, String> {
    let files = client_cert::Files {
        root: root.trim().to_string(),
        cert: cert.trim().to_string(),
        key: key.trim().to_string(),
    };
    client_cert::renew_now(&command, &files).await
}

/// Backslash commands: the text goes to the real `psql`, unfiltered. If `psql` is not installed the
/// built-in read-only catalog commands (`meta.rs`) are used instead.
#[tauri::command]
async fn execute_meta_command(
    runs: State<'_, Runs>,
    connection: ConnectionParams,
    command_text: String,
    psql_path: Option<String>,
    use_fallback: Option<bool>,
    run_id: Option<String>,
) -> Result<meta::MetaOutput, String> {
    if connection.db_type != DbType::Postgres {
        return Err(match connection.db_type {
            DbType::Kafka => "Backslash commands are only available for Postgres connections.".to_string(),
            _ => "Backslash commands are only available for Postgres connections. For ClickHouse use SHOW DATABASES, SHOW TABLES, DESCRIBE TABLE <name>.".to_string(),
        });
    }
    let run = runs.start(run_id);
    let guard = run.registry().begin();
    let password = blocking_password(&connection.id).await?;

    match psql::execute(&connection, &password, &command_text, &guard, psql_path.as_deref()).await {
        Ok(text) => Ok(meta::MetaOutput { text }),
        Err(psql::PsqlError::Failed(message)) => Err(message),
        Err(psql::PsqlError::NotInstalled(message)) if use_fallback == Some(false) => Err(message),
        Err(psql::PsqlError::NotInstalled(_)) => meta::execute(&connection, &password, &command_text, &guard)
            .await
            .map_err(|e| format!("psql is not installed, so only the built-in read-only commands are available. {e}")),
    }
}

/// Stops one run, or every run of the window when no run_id is given.
#[tauri::command]
async fn cancel_query(runs: State<'_, Runs>, run_id: Option<String>) -> Result<(), String> {
    match run_id {
        Some(id) => runs.cancel(&id).await,
        None => runs.cancel_all().await,
    }
    Ok(())
}

async fn blocking_password(connection_id: &str) -> Result<String, String> {
    let id = connection_id.to_string();
    tokio::task::spawn_blocking(move || secrets::password_or_empty(&id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_password(connection_id: String, password: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || secrets::set(&connection_id, &password))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn delete_password(connection_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || secrets::delete(&connection_id))
        .await
        .map_err(|e| e.to_string())?
}

/// The saved password itself (used by the eye icon in the connection form and by "export with passwords").
#[tauri::command]
async fn get_password(connection_id: String) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || secrets::get(&connection_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn has_password(connection_id: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || secrets::get(&connection_id).map(|p| p.is_some()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn storage_read(app: AppHandle, name: String) -> Result<Option<String>, String> {
    storage::read(&app, &name).await
}

#[tauri::command]
async fn storage_write(app: AppHandle, name: String, content: String) -> Result<(), String> {
    storage::write(&app, &name, &content).await
}

/// Where the app keeps its files (shown in Settings).
#[tauri::command]
async fn storage_dir(app: AppHandle) -> Result<String, String> {
    storage::dir(&app).map(|p| p.display().to_string())
}

#[tauri::command]
async fn storage_quarantine(app: AppHandle, name: String) -> Result<Option<String>, String> {
    storage::quarantine(&app, &name).await
}

/// What agents did through `sauron --mcp`, newest first (the Agent tab).
#[tauri::command]
async fn agent_log_list(app: AppHandle) -> Result<Vec<agent_log::Entry>, String> {
    let dir = storage::dir(&app)?;
    tokio::task::spawn_blocking(move || agent_log::list(&dir)).await.map_err(|e| e.to_string())
}

/// Id of the newest agent call, cheap enough to poll for the "new calls" badge.
#[tauri::command]
async fn agent_log_latest(app: AppHandle) -> Result<Option<String>, String> {
    let dir = storage::dir(&app)?;
    tokio::task::spawn_blocking(move || agent_log::latest(&dir)).await.map_err(|e| e.to_string())
}

/// The rows an agent got for one call, `None` when that call returned no table.
#[tauri::command]
async fn agent_log_result(app: AppHandle, id: String) -> Result<Option<agent_log::Table>, String> {
    let dir = storage::dir(&app)?;
    tokio::task::spawn_blocking(move || agent_log::result(&dir, &id)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn agent_log_clear(app: AppHandle) -> Result<(), String> {
    let dir = storage::dir(&app)?;
    tokio::task::spawn_blocking(move || agent_log::clear(&dir)).await.map_err(|e| e.to_string())?
}

/// The executable the agent has to start for the MCP server (shown in Settings).
#[tauri::command]
fn mcp_executable() -> Result<String, String> {
    std::env::current_exe()
        .map(|p| p.display().to_string())
        .map_err(|e| e.to_string())
}

/// `sauron --mcp [--allow-writes]`: an MCP server on stdin / stdout for AI agents, no window (see `mcp.rs`).
pub fn run_mcp(allow_writes: bool) -> Result<(), String> {
    mcp::run(allow_writes)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    executable::remember("Quit Sauron and open it again.");
    tauri::Builder::default()
        .manage(Runs::default())
        .manage(updater::PendingUpdate::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            secrets::init(app.path().app_data_dir()?);
            client_cert::init(app.path().app_data_dir()?);
            let handle = app.handle().clone();
            client_cert::on_renewal(move |notice| {
                let _ = handle.emit("cert-renewal", notice);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            execute_query,
            execute_script,
            test_connection,
            execute_meta_command,
            cancel_query,
            save_password,
            delete_password,
            has_password,
            get_password,
            storage_read,
            storage_write,
            storage_quarantine,
            storage_dir,
            mcp_executable,
            agent_log_list,
            agent_log_latest,
            agent_log_result,
            agent_log_clear,
            renew_certificates,
            updater::check_for_update,
            updater::install_update,
            updater::restart_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

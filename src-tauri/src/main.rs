// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--mcp") {
        let allow_writes = args.iter().any(|a| a == "--allow-writes");
        let allow_unsafe_psql = args.iter().any(|a| a == "--allow-unsafe-psql");
        if let Err(e) = sauron_lib::run_mcp(allow_writes, allow_unsafe_psql) {
            eprintln!("sauron --mcp: {e}");
            std::process::exit(1);
        }
        return;
    }
    sauron_lib::run()
}

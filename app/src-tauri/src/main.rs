// Prevents an additional console window in release builds, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    local_llm_server_app_lib::run()
}

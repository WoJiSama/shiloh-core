use std::{path::Path, path::PathBuf, process::Stdio};
use tokio::process::Command;

pub fn launch(executable: PathBuf, root: &Path) -> bool {
    let launched = Command::new(executable)
        .current_dir(root)
        .arg("--new-window")
        .arg(root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Ok(mut child) = launched {
        tokio::spawn(async move { let _ = child.wait().await; });
        return true;
    }
    false
}

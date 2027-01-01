# Hespera desktop companion

The companion has its own compact window. Click the avatar or right-click it to open its menu. Drag the grip at the top to move it. Use the menu to dock it at either side of the current display or switch between the avatar and orb. The tray icon toggles the companion. The tray menu also opens the existing Desktop window and Quick Controls.

Quick Controls use Ctrl+Shift+Space by default and Super+Shift+Space on macOS. Change the combination in Desktop settings. Chat sends to the current role. Progress, Devices, and Workflows use your connected Hespera instance. The instance must grant companion controls to this particular device before it can act on your behalf. Approval and loop prompts use the current request from Hespera.

Drop one regular file of up to 6 MiB on the avatar. Choose a destination, review the file name and size, then confirm the send. A device transfer can use the direct connection with server fallback, or use the server explicitly. A workflow task book attachment must be UTF-8 Markdown of up to 8 KiB. The desktop keeps the selected bytes in memory for two minutes.

A visual skin can be a static PNG, a GIF, or a sequence of PNG frames selected together. Sequence frames play in natural file-name order and use the first frame when reduced motion is enabled. Imports are local to the running companion. Imports allow up to 2 MiB encoded data, 32 frames, 512 pixels per edge, and 4,194,304 total decoded canvas pixels. Skins use the built-in browser image decoder after format validation.

Select a display in Quick Controls and press **Select screenshot region**. Drag a selection on that display, review the selection outline, and confirm the capture. Each selection stays within one monitor and maps to that display's captured pixel dimensions. The desktop shows a preview before you can confirm sending it. The existing Desktop window can also capture a region on its current display and save the preview locally. Screenshots may require system permission.

## Native testing

Windows uses the native window region to make the blank corners of the companion click through and clip the half-hidden orb when docked. Other systems use a small transparent window. Desktop positioning, always-on-top behavior, and global shortcuts are subject to the OS or compositor. Wayland compositor restrictions can limit positioning and capture. Release validation should exercise the packaged client on each target platform, including mixed-DPI displays and system screenshot permissions.

Run the desktop UI checks from the repository root.

```powershell
npm --prefix clients/desktop-tauri/ui run typecheck
npm --prefix clients/desktop-tauri/ui run test
npm --prefix clients/desktop-tauri/ui run build
```

Run Rust unit tests from `src-tauri` with the workspace's supported Rust toolchain and native desktop build dependencies installed.

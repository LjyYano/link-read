//! Native filesystem, process, and desktop operations shared by the Tauri commands.
use std::{
    env,
    ffi::OsStr,
    fs::{self, File, Metadata, OpenOptions, TryLockError},
    io,
    path::{Path, PathBuf},
    process::Command,
};

#[cfg(unix)]
use std::os::unix::{
    fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    process::CommandExt,
};

#[cfg(windows)]
use std::os::windows::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
    process::CommandExt,
};

pub fn is_reparse_metadata(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

pub fn is_symlink_or_reparse(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| is_reparse_metadata(&meta))
}

fn open_regular(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || is_reparse_metadata(&meta) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    Ok(file)
}

pub fn open_regular_read(path: &Path) -> io::Result<File> {
    open_regular(OpenOptions::new().read(true), path)
}

pub fn open_private_rw(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    options.mode(0o600);
    open_regular(&mut options, path)
}

pub fn create_regular_file(path: &Path, mode: u32) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(mode);
    #[cfg(windows)]
    let _ = mode;
    open_regular(&mut options, path)
}

pub fn lock_file(path: &Path) -> io::Result<File> {
    let file = open_private_rw(path)?;
    file.lock()?;
    Ok(file)
}

pub fn try_lock_file(path: &Path) -> io::Result<Option<File>> {
    let file = open_private_rw(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

pub fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    for ancestor in path.ancestors() {
        if is_symlink_or_reparse(ancestor) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "directory contains a reparse point",
            ));
        }
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !is_reparse_metadata(&meta) => return Ok(()),
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "not a regular directory",
            ))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }

    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(path)?;
    if is_symlink_or_reparse(path) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular directory",
        ));
    }
    #[cfg(unix)]
    let _ = set_private_dir_permissions(path);
    Ok(())
}

#[cfg(unix)]
pub fn set_private_dir_permissions(path: &Path) -> io::Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

pub fn set_private_file_permissions(file: &File) -> io::Result<()> {
    set_file_mode(file, 0o600)
}

pub fn set_file_mode(file: &File, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    file.set_permissions(fs::Permissions::from_mode(mode))?;
    #[cfg(windows)]
    let _ = (file, mode); // Files inherit the ACL of their destination directory.
    Ok(())
}

pub fn has_private_file_permissions(meta: &Metadata) -> bool {
    #[cfg(unix)]
    return meta.permissions().mode() & 0o077 == 0;
    #[cfg(windows)]
    return !is_reparse_metadata(meta);
}

#[cfg(unix)]
pub fn replace_file(src: &Path, dst: &Path) -> io::Result<()> {
    fs::rename(src, dst)
}

#[cfg(windows)]
pub fn replace_file(src: &Path, dst: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, SetFileAttributesW, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_TEMPORARY,
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let attributes = fs::symlink_metadata(src)?.file_attributes();
    let src = wide_absolute_path(src)?;
    let dst = wide_absolute_path(dst)?;
    // NamedTempFile creates files with Windows' temporary caching hint.
    if attributes & FILE_ATTRIBUTE_TEMPORARY != 0 {
        let durable = attributes & !FILE_ATTRIBUTE_TEMPORARY;
        let durable = if durable == 0 {
            FILE_ATTRIBUTE_NORMAL
        } else {
            durable
        };
        if unsafe { SetFileAttributesW(src.as_ptr(), durable) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    if unsafe {
        MoveFileExW(
            src.as_ptr(),
            dst.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(windows)]
    let _ = path; // The replacement already uses MOVEFILE_WRITE_THROUGH.
    Ok(())
}

pub fn directory_sync_unsupported(error: &io::Error) -> bool {
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::EINVAL) {
        return true;
    }
    error.kind() == io::ErrorKind::Unsupported
}

pub fn configure_std_command(command: &mut Command) {
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW};
        // std invokes .cmd/.bat files via cmd.exe with its own argument escaping.
        command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
}

pub fn configure_tokio_command(command: &mut tokio::process::Command) {
    configure_std_command(command.as_std_mut());
}

pub fn spawn_grouped(
    command: &mut tokio::process::Command,
) -> io::Result<(tokio::process::Child, ProcessGroupHandle)> {
    configure_tokio_command(command);
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{
            CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        };
        // Assign the job before any npm shim or CLI can start its own children.
        command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED);
    }
    let child = command.kill_on_drop(true).spawn()?;
    let group = ProcessGroupHandle::attach(&child)?;
    #[cfg(windows)]
    resume_primary_thread(
        child
            .id()
            .ok_or_else(|| io::Error::other("child has no PID"))?,
    )?;
    Ok((child, group))
}

#[cfg(windows)]
fn resume_primary_thread(pid: u32) -> io::Result<()> {
    use std::{
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    };
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD,
                THREADENTRY32,
            },
            Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
        },
    };

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = THREADENTRY32 {
        dwSize: size_of::<THREADENTRY32>() as u32,
        ..unsafe { std::mem::zeroed() }
    };
    let mut found = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        if entry.th32OwnerProcessID == pid {
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread.is_null() {
                return Err(io::Error::last_os_error());
            }
            let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
            let previous_count = unsafe { ResumeThread(thread.as_raw_handle()) };
            if previous_count == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            if previous_count > 0 {
                return Ok(());
            }
        }
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        found = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    Err(io::Error::last_os_error())
}

#[cfg(unix)]
pub struct ProcessGroupHandle {
    pgid: i32,
}

#[cfg(unix)]
impl ProcessGroupHandle {
    pub fn attach(child: &tokio::process::Child) -> io::Result<Self> {
        child
            .id()
            .filter(|id| *id > 0)
            .map(|id| Self::from_pgid(id as i32))
            .ok_or_else(|| io::Error::other("child has no process group"))
    }

    pub(crate) fn from_pgid(pgid: i32) -> Self {
        Self { pgid }
    }

    #[cfg(test)]
    pub(crate) fn pgid_for_test(&self) -> i32 {
        self.pgid
    }

    pub fn terminate(&self) -> io::Result<()> {
        self.signal(libc::SIGTERM)
    }

    pub fn kill(&self) -> io::Result<()> {
        self.signal(libc::SIGKILL)
    }

    pub fn is_alive(&self) -> bool {
        if self.pgid <= 0 {
            return false;
        }
        let result = unsafe { libc::kill(-self.pgid, 0) };
        result == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    fn signal(&self, signal: i32) -> io::Result<()> {
        if self.pgid > 0 && unsafe { libc::kill(-self.pgid, signal) } != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) {
                return Err(error);
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
pub struct ProcessGroupHandle(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl ProcessGroupHandle {
    pub fn attach(child: &tokio::process::Child) -> io::Result<Self> {
        use std::{mem::size_of_val, os::windows::io::FromRawHandle, ptr};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let process = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("child has no process handle"))?;
        let raw_job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if raw_job.is_null() {
            return Err(io::Error::last_os_error());
        }
        // OwnedHandle closes the non-inheritable job handle, including on error.
        let job = Self(unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw_job) });
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if unsafe {
            SetInformationJobObject(
                raw_job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of_val(&limits) as u32,
            )
        } == 0
            || unsafe { AssignProcessToJobObject(raw_job, process) } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    pub fn terminate(&self) -> io::Result<()> {
        self.kill()
    }

    pub fn kill(&self) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;

        if unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn is_alive(&self) -> bool {
        use std::{mem::size_of_val, os::windows::io::AsRawHandle, ptr};
        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicAccountingInformation, QueryInformationJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        };
        let mut counters: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        let queried = unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&mut counters as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of_val(&counters) as u32,
                ptr::null_mut(),
            )
        };
        queried == 0 || counters.ActiveProcesses != 0
    }
}

#[cfg(windows)]
fn executable_extensions() -> Vec<String> {
    let mut extensions = vec!["exe".to_owned(), "cmd".into(), "bat".into(), "com".into()];
    if let Ok(value) = env::var("PATHEXT") {
        for ext in value.split(';').filter_map(|ext| ext.strip_prefix('.')) {
            if !ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
                let ext = ext.to_ascii_lowercase();
                if !extensions.contains(&ext) {
                    extensions.push(ext);
                }
            }
        }
    }
    extensions
}

pub fn is_executable_file(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(meta) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    let executable = meta.permissions().mode() & 0o111 != 0;
    #[cfg(windows)]
    let executable = path.extension().and_then(OsStr::to_str).is_some_and(|ext| {
        executable_extensions()
            .iter()
            .any(|candidate| ext.eq_ignore_ascii_case(candidate))
    });
    meta.is_file() && executable
}

pub fn find_executable(dir: &Path, name: &str) -> Option<PathBuf> {
    let path = dir.join(name);
    if is_executable_file(&path) {
        return Some(path);
    }
    #[cfg(windows)]
    if path.extension().is_none() {
        return executable_extensions()
            .into_iter()
            .map(|ext| path.with_extension(ext))
            .find(|candidate| is_executable_file(candidate));
    }
    None
}

pub fn home_dir() -> Option<PathBuf> {
    #[cfg(unix)]
    let key = "HOME";
    #[cfg(windows)]
    let key = "USERPROFILE";
    env::var_os(key).map(PathBuf::from)
}

pub fn command_paths() -> Vec<PathBuf> {
    let mut paths = env::var_os("PATH").map_or_else(Vec::new, |path| {
        env::split_paths(&path)
            .filter(|path| path.is_absolute())
            .collect()
    });
    #[cfg(unix)]
    {
        paths.extend(
            [
                "/opt/homebrew/bin",
                "/opt/homebrew/sbin",
                "/usr/local/bin",
                "/usr/bin",
                "/bin",
            ]
            .map(PathBuf::from),
        );
        if let Some(home) = home_dir() {
            paths.extend(
                [
                    ".local/bin",
                    ".npm-global/bin",
                    ".volta/bin",
                    ".bun/bin",
                    ".deno/bin",
                ]
                .map(|directory| home.join(directory)),
            );
        }
    }
    #[cfg(windows)]
    for (variable, directory) in [
        ("APPDATA", "npm"),
        ("LOCALAPPDATA", "Programs"),
        ("USERPROFILE", ".local/bin"),
        ("USERPROFILE", ".cargo/bin"),
        ("ProgramFiles", "nodejs"),
    ] {
        if let Some(path) = env::var_os(variable)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
        {
            paths.push(path.join(directory));
        }
    }
    paths
}

#[cfg(windows)]
fn wide_path(value: &OsStr) -> io::Result<Vec<u16>> {
    let mut wide: Vec<u16> = value.encode_wide().collect();
    if wide.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "embedded NUL"));
    }
    wide.push(0);
    Ok(wide)
}

#[cfg(windows)]
fn wide_absolute_path(path: &Path) -> io::Result<Vec<u16>> {
    use std::path::{Component, Prefix};

    let path = std::path::absolute(path)?;
    let wide = wide_path(path.as_os_str())?;
    let mut verbatim = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(_) => r"\\?\".encode_utf16().collect::<Vec<_>>(),
            Prefix::UNC(..) => {
                let mut buffer: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
                buffer.extend_from_slice(&wide[2..]);
                return Ok(buffer);
            }
            _ => return Ok(wide),
        },
        _ => return Ok(wide),
    };
    verbatim.extend(wide);
    Ok(verbatim)
}

#[cfg(windows)]
fn shell_open(target: &OsStr) -> io::Result<()> {
    use std::ptr;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let target = wide_path(target)?;
    let verb = wide_path(OsStr::new("open"))?;
    let status = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if status <= 32 {
        return Err(io::Error::other(format!("ShellExecuteW returned {status}")));
    }
    Ok(())
}

#[cfg(not(windows))]
fn shell_open(target: &OsStr) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    let program = "/usr/bin/open";
    #[cfg(not(target_os = "macos"))]
    let program = "xdg-open";
    let status = Command::new(program).arg(target).status()?;
    if !status.success() {
        return Err(io::Error::other(format!("{program} exited with {status}")));
    }
    Ok(())
}

pub fn open_url(url: &str) -> crate::AppResult<()> {
    let url = crate::types::external_url(url)?;
    shell_open(OsStr::new(url.as_str()))
        .map_err(|error| crate::details("Could not open the link", error))
}

pub fn open_file(path: &Path) -> crate::AppResult<()> {
    shell_open(path.as_os_str()).map_err(|error| crate::details("Could not open the file", error))
}

pub fn reveal_in_file_manager(path: &Path) -> crate::AppResult<()> {
    #[cfg(target_os = "macos")]
    let result = Command::new("/usr/bin/open").arg("-R").arg(path).status();
    #[cfg(windows)]
    let result = (|| {
        use std::{ffi::OsString, os::windows::ffi::OsStringExt};

        let target = path.canonicalize()?;
        let mut argument = OsString::from("/select,\"");
        let wide: Vec<u16> = target.as_os_str().encode_wide().collect();
        let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
        let unc_prefix: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
        // Explorer expects ordinary drive/UNC paths, even when canonicalize returned a verbatim path.
        if let Some(unc) = wide.strip_prefix(unc_prefix.as_slice()) {
            argument.push(r"\\");
            argument.push(OsString::from_wide(unc));
        } else {
            argument.push(OsString::from_wide(
                wide.strip_prefix(prefix.as_slice()).unwrap_or(&wide),
            ));
        }
        argument.push("\"");
        let explorer = env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|root| root.is_absolute())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    "Windows system directory unavailable",
                )
            })?
            .join("explorer.exe");
        let mut command = Command::new(explorer);
        configure_std_command(&mut command);
        command.raw_arg(argument).spawn().map(|_| ())
    })();
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let result = shell_open(path.parent().unwrap_or(path).as_os_str());
    #[cfg(target_os = "macos")]
    let result = result.and_then(|status| {
        if status.success() {
            Ok(())
        } else {
            Err(io::Error::other(format!("open exited with {status}")))
        }
    });
    result
        .map_err(|error| crate::details("Could not reveal the article in the file manager", error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_lock_contends_and_releases() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.lock");
        let lock = lock_file(&path).unwrap();
        assert!(try_lock_file(&path).unwrap().is_none());
        drop(lock);
        assert!(try_lock_file(&path).unwrap().is_some());
    }

    #[test]
    fn replacement_overwrites_a_regular_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let mut temp = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        use std::io::Write;
        fs::write(&path, b"old").unwrap();
        temp.write_all(b"new").unwrap();
        let temp = temp.into_temp_path();
        replace_file(&temp, &path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert!(!temp.exists());
        assert!(open_regular_read(dir.path()).is_err());
        #[cfg(windows)]
        assert_eq!(
            fs::metadata(path).unwrap().file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_TEMPORARY,
            0
        );
    }

    #[cfg(windows)]
    #[test]
    fn job_handle_closes_the_child_and_its_descendant() {
        use std::{
            os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
            time::Duration,
        };
        use windows_sys::Win32::{
            Foundation::WAIT_OBJECT_0,
            System::Threading::{OpenProcess, WaitForSingleObject},
        };

        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("descendant");
        let mut command = tokio::process::Command::new(env::current_exe().unwrap());
        command
            .args(["--exact", "platform::tests::job_test_worker"])
            .env("LINKREAD_TEST_JOB_DESCENDANT", &ready);
        tauri::async_runtime::block_on(async {
            let (mut child, job) = spawn_grouped(&mut command).unwrap();
            let pid = tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Some(pid) = fs::read_to_string(&ready)
                        .ok()
                        .and_then(|text| text.strip_suffix('\n')?.parse().ok())
                    {
                        break pid;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            const SYNCHRONIZE: u32 = 0x0010_0000;
            let descendant = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
            assert!(!descendant.is_null());
            let descendant = unsafe { OwnedHandle::from_raw_handle(descendant) };
            assert!(job.is_alive());
            drop(job);
            assert!(!tokio::time::timeout(Duration::from_secs(5), child.wait())
                .await
                .unwrap()
                .unwrap()
                .success());
            assert_eq!(
                unsafe { WaitForSingleObject(descendant.as_raw_handle(), 5000) },
                WAIT_OBJECT_0
            );
        });
    }

    #[cfg(windows)]
    #[test]
    fn job_test_worker() {
        if env::var_os("LINKREAD_TEST_JOB_LEAF").is_some() {
            std::thread::sleep(std::time::Duration::from_secs(20));
        } else if let Some(ready) = env::var_os("LINKREAD_TEST_JOB_DESCENDANT") {
            let mut command = Command::new(env::current_exe().unwrap());
            configure_std_command(&mut command);
            let mut descendant = command
                .args(["--exact", "platform::tests::job_test_worker"])
                .env("LINKREAD_TEST_JOB_LEAF", "1")
                .spawn()
                .unwrap();
            fs::write(ready, format!("{}\n", descendant.id())).unwrap();
            let _ = descendant.wait().unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn regular_file_operations_reject_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("real");
        let link = dir.path().join("link");
        fs::write(&path, b"untouched").unwrap();
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(is_symlink_or_reparse(&link));
        assert!(open_regular_read(&link).is_err());
        assert!(open_private_rw(&link).is_err());
        assert!(create_private_dir(&link).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"untouched");
    }
}

use std::{
    collections::{HashMap, HashSet, VecDeque},
    env,
    ffi::OsString,
    fs,
    future::{poll_fn, Future},
    io::{self, Write},
    path::{Path, PathBuf},
    pin::pin,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex, MutexGuard, RwLock},
    task::Poll,
    time::{Duration, Instant},
};

use serde::de::DeserializeOwned;
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::oneshot,
};

use crate::{
    credentials,
    platform::{self, home_dir, ProcessGroupHandle},
    tools::{ToolKind, ToolSpec},
    types::{
        details, preview_id, subtitle_file, validated_api_base_url, video_url,
        youtube_cookie_args, AppResult, Article, ArticleChatAnswer, ArticleChatDelta, AsrOptions,
        GenerationFailure, GenerationResult, LibrarySearchResult, Progress, Provider, SidecarEvent,
        YoutubeCookieOptions,
    },
};

pub use crate::platform::{command_paths, is_executable_file as executable_file};

pub const GENERATION_CANCEL_GRACE: Duration = Duration::from_secs(5);
pub const MAX_SIDECAR_STDOUT: u64 = 64 * 1024 * 1024;

pub fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

pub struct Locations {
    pub data: PathBuf,
    library: RwLock<PathBuf>,
    pub search_queries: ActiveQueries,
    pub default_library: PathBuf,
    pub env_override: Option<PathBuf>,
    language: Mutex<String>,
}

impl Locations {
    pub fn new(
        data: PathBuf,
        library: PathBuf,
        default_library: PathBuf,
        env_override: Option<PathBuf>,
    ) -> Self {
        Self {
            data,
            library: RwLock::new(library),
            search_queries: ActiveQueries::default(),
            default_library,
            env_override,
            language: Mutex::new("en".into()),
        }
    }

    pub fn for_test(data: PathBuf, library: PathBuf) -> Self {
        let default_library = data.join("library");
        Self::new(data, library, default_library, None)
    }

    pub fn library(&self) -> PathBuf {
        self.library
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub fn set_library(&self, next: PathBuf) {
        let mut library = self
            .library
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if *library != next {
            *library = next;
            self.search_queries.cancel_all();
        }
    }

    pub fn cache_dir(&self) -> PathBuf {
        crate::storage_location::cache_dir_for(&self.data, &self.library())
    }

    pub fn is_default_library(&self, library: &Path) -> bool {
        crate::storage_location::normalize_lexical(library)
            == crate::storage_location::normalize_lexical(&self.default_library)
    }

    pub fn language(&self) -> String {
        lock_unpoisoned(&self.language).clone()
    }

    pub fn set_language(&self, language: String) {
        *lock_unpoisoned(&self.language) = language;
    }
}

#[derive(Default)]
pub struct ActiveQueries(Mutex<HashMap<u32, Arc<ProcessGroupHandle>>>);

impl ActiveQueries {
    pub fn cancel_all(&self) {
        for (_, group) in lock_unpoisoned(&self.0).drain() {
            let _ = group.kill();
        }
    }

    pub fn cancel_all_on_exit(&self, grace: Duration) {
        let groups: Vec<_> = lock_unpoisoned(&self.0)
            .drain()
            .map(|(_, group)| group)
            .collect();
        if groups.is_empty() {
            return;
        }
        for group in &groups {
            let _ = group.terminate();
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if groups.iter().all(|group| !group.is_alive()) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        for group in &groups {
            let _ = group.kill();
        }
    }
}

#[derive(Default)]
pub struct ArticleChatProcesses(Mutex<ArticleChatProcessState>);

#[derive(Default)]
struct ArticleChatProcessState {
    active: HashMap<String, ActiveChatProcess>,
    mutating_articles: HashSet<String>,
    switching_library: bool,
    cancelled_requests: VecDeque<String>,
    finished_requests: VecDeque<String>,
    exiting: bool,
}

impl ArticleChatProcessState {
    fn has_active_for_article(&self, article_id: &str) -> bool {
        self.active
            .values()
            .any(|process| process.article_id == article_id)
    }
}

struct ActiveChatProcess {
    article_id: String,
    group: Option<ProcessGroupHandle>,
    cancel_deadline: Option<Instant>,
    cancel_notice: Option<oneshot::Sender<Instant>>,
}

pub struct ArticleChatRequest<'a> {
    processes: &'a ArticleChatProcesses,
    request_id: &'a str,
}

impl Drop for ArticleChatRequest<'_> {
    fn drop(&mut self) {
        let mut state = lock_unpoisoned(&self.processes.0);
        state.active.remove(self.request_id);
        remember_request(&mut state.finished_requests, self.request_id);
    }
}

pub struct ArticleChatMutation<'a> {
    processes: &'a ArticleChatProcesses,
    article_id: Option<String>,
}

impl Drop for ArticleChatMutation<'_> {
    fn drop(&mut self) {
        let mut state = lock_unpoisoned(&self.processes.0);
        if let Some(article_id) = self.article_id.as_deref() {
            state.mutating_articles.remove(article_id);
        } else {
            state.switching_library = false;
        }
    }
}

struct ArticleChatChild<'a> {
    request: &'a ArticleChatRequest<'a>,
    child: Child,
    // Hold the parent's watchdog pipe until the process is reaped or killed.
    _stdin: Option<ChildStdin>,
}

impl Drop for ArticleChatChild<'_> {
    fn drop(&mut self) {
        self.request.kill_group();
    }
}

fn chat_cancelled() -> GenerationFailure {
    GenerationFailure::context(
        "Article question cancelled".into(),
        "cancelled",
        "cancelled",
    )
}

impl ArticleChatProcesses {
    pub fn begin<'a>(
        &'a self,
        request_id: &'a str,
        article_id: &str,
    ) -> GenerationResult<ArticleChatRequest<'a>> {
        if request_id.is_empty() || request_id.len() > 128 {
            return Err(GenerationFailure::core(
                "Invalid article question request ID".into(),
            ));
        }
        let mut state = lock_unpoisoned(&self.0);
        if state.exiting || state.cancelled_requests.iter().any(|id| id == request_id) {
            return Err(chat_cancelled());
        }
        if state.active.contains_key(request_id)
            || state.finished_requests.iter().any(|id| id == request_id)
        {
            return Err(GenerationFailure::context(
                "This article question request ID is already in use".into(),
                "article_chat_request_duplicate",
                "retry",
            ));
        }
        let busy = if state.switching_library || state.mutating_articles.contains(article_id) {
            Some("The article is being updated. Try asking again shortly")
        } else if state.has_active_for_article(article_id) {
            Some("This article already has a question in progress")
        } else if state.active.len() >= 2 {
            Some("Two article questions are already in progress. Try again when one finishes")
        } else {
            None
        };
        if let Some(message) = busy {
            return Err(GenerationFailure::context(
                message.into(),
                "article_chat_busy",
                "retry",
            ));
        }
        state.active.insert(
            request_id.to_owned(),
            ActiveChatProcess {
                article_id: article_id.to_owned(),
                group: None,
                cancel_deadline: None,
                cancel_notice: None,
            },
        );
        Ok(ArticleChatRequest {
            processes: self,
            request_id,
        })
    }

    pub fn has_active_for_article(&self, article_id: &str) -> bool {
        lock_unpoisoned(&self.0).has_active_for_article(article_id)
    }

    pub fn begin_mutation(&self, article_id: &str) -> AppResult<ArticleChatMutation<'_>> {
        {
            let mut state = lock_unpoisoned(&self.0);
            if state.switching_library || !state.mutating_articles.insert(article_id.to_owned()) {
                return Err("The article is being updated. Try again shortly.".into());
            }
        }
        let guard = ArticleChatMutation {
            processes: self,
            article_id: Some(article_id.to_owned()),
        };
        // Check once the reservation prevents a new question from starting.
        if self.has_active_for_article(article_id) {
            return Err(
                "An article question is in progress. Wait for it to finish or stop it first."
                    .into(),
            );
        }
        Ok(guard)
    }

    pub fn begin_library_change(&self) -> AppResult<ArticleChatMutation<'_>> {
        let mut state = lock_unpoisoned(&self.0);
        if state.switching_library
            || !state.active.is_empty()
            || !state.mutating_articles.is_empty()
        {
            return Err(
                "Wait for article conversations to finish before switching the library location."
                    .into(),
            );
        }
        state.switching_library = true;
        Ok(ArticleChatMutation {
            processes: self,
            article_id: None,
        })
    }

    pub fn cancel(&self, request_id: &str) -> AppResult<()> {
        self.cancel_with_grace(request_id, GENERATION_CANCEL_GRACE)
    }

    fn cancel_with_grace(&self, request_id: &str, grace: Duration) -> AppResult<()> {
        if request_id.is_empty() || request_id.len() > 128 {
            return Err("Invalid article question request ID".into());
        }
        let mut state = lock_unpoisoned(&self.0);
        if let Some(process) = state.active.get_mut(request_id) {
            return process.cancel(grace);
        }
        if !state.finished_requests.iter().any(|id| id == request_id) {
            remember_request(&mut state.cancelled_requests, request_id);
        }
        Ok(())
    }

    pub fn cancel_all_on_exit(&self, grace: Duration) {
        let deadline = Instant::now() + grace;
        {
            let mut state = lock_unpoisoned(&self.0);
            state.exiting = true;
            for process in state.active.values_mut() {
                let _ = process.cancel(grace);
            }
        }
        while Instant::now() < deadline {
            let alive = lock_unpoisoned(&self.0).active.values().any(|process| {
                process
                    .group
                    .as_ref()
                    .is_some_and(ProcessGroupHandle::is_alive)
            });
            if !alive {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        for process in lock_unpoisoned(&self.0).active.values_mut() {
            process.kill_group();
        }
    }
}

impl ActiveChatProcess {
    fn cancel(&mut self, grace: Duration) -> AppResult<()> {
        if self.cancel_deadline.is_none() {
            if let Some(group) = &self.group {
                group
                    .terminate()
                    .map_err(|error| details("Could not stop the article question", error))?;
            }
            let deadline = Instant::now() + grace;
            self.cancel_deadline = Some(deadline);
            if let Some(notice) = self.cancel_notice.take() {
                let _ = notice.send(deadline);
            }
        }
        Ok(())
    }

    fn kill_group(&mut self) {
        if let Some(group) = self.group.take() {
            let _ = group.kill();
        }
    }
}

impl ArticleChatRequest<'_> {
    fn kill_group(&self) {
        if let Some(process) = lock_unpoisoned(&self.processes.0)
            .active
            .get_mut(self.request_id)
        {
            process.kill_group();
        }
    }

    fn is_cancelled(&self) -> bool {
        lock_unpoisoned(&self.processes.0)
            .active
            .get(self.request_id)
            .is_some_and(|process| process.cancel_deadline.is_some())
    }

    fn spawn(
        &self,
        command: &mut Command,
    ) -> GenerationResult<(ArticleChatChild<'_>, oneshot::Receiver<Instant>)> {
        let mut state = lock_unpoisoned(&self.processes.0);
        let active = state
            .active
            .get_mut(self.request_id)
            .expect("request owns its registration");
        if active.cancel_deadline.is_some() {
            return Err(chat_cancelled());
        }
        command
            .env("LINKREAD_WATCH_PARENT", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let (mut child, group) = platform::spawn_grouped(command).map_err(|error| {
            GenerationFailure::context(
                details("Could not start the LinkRead core", error),
                "core_setup",
                "setup",
            )
        })?;
        let stdin = child.stdin.take();
        let (notice, cancelled) = oneshot::channel();
        active.group = Some(group);
        active.cancel_notice = Some(notice);
        Ok((
            ArticleChatChild {
                request: self,
                child,
                _stdin: stdin,
            },
            cancelled,
        ))
    }

    fn try_reap(&self, child: &mut Child) -> io::Result<Option<ExitStatus>> {
        let mut state = lock_unpoisoned(&self.processes.0);
        let active = state
            .active
            .get_mut(self.request_id)
            .expect("request owns its registration");
        let Some(status) = child.try_wait()? else {
            return Ok(None);
        };
        if active.cancel_deadline.is_some()
            && active
                .group
                .as_ref()
                .is_some_and(ProcessGroupHandle::is_alive)
        {
            return Ok(None);
        }
        active.group = None;
        Ok(Some(status))
    }
}

#[derive(Default)]
pub struct Generation(pub Mutex<GenerationState>);

#[derive(Default)]
pub struct GenerationState {
    pub active: Option<ActiveProcess>,
    pub updating: bool,
    pub storage_changing: bool,
    pub exiting: bool,
    pub cancelled_requests: VecDeque<String>,
    pub finished_requests: VecDeque<String>,
}

pub struct ActiveProcess {
    pub request_id: String,
    pub source_key: Option<String>,
    pub group: Option<ProcessGroupHandle>,
    pub leader_status: Option<ExitStatus>,
    pub cancel_deadline: Option<Instant>,
    pub cancel_notice: Option<oneshot::Sender<Instant>>,
}

pub struct GenerationChild<'a> {
    pub generation: &'a Generation,
    pub request_id: &'a str,
    pub child: Child,
    pub stdin: Option<ChildStdin>,
}

impl Drop for GenerationChild<'_> {
    fn drop(&mut self) {
        // Close parent watchdog stdin first, then clear ownership while child pins its PID.
        self.stdin.take();
        self.generation.kill_owned_group(self.request_id, false);
    }
}

pub struct UpdateInstall<'a> {
    pub generation: &'a Generation,
}

impl Drop for UpdateInstall<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(&self.generation.0).updating = false;
    }
}

pub struct StorageChangeGuard<'a> {
    pub generation: &'a Generation,
}

impl Drop for StorageChangeGuard<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(&self.generation.0).storage_changing = false;
    }
}

impl Generation {
    pub fn begin_update(&self) -> AppResult<UpdateInstall<'_>> {
        let mut state = lock_unpoisoned(&self.0);
        if state.active.is_some() || state.updating || state.storage_changing || state.exiting {
            return Err("update_busy".into());
        }
        state.updating = true;
        Ok(UpdateInstall { generation: self })
    }

    pub fn begin_storage_change(&self) -> AppResult<StorageChangeGuard<'_>> {
        let mut state = lock_unpoisoned(&self.0);
        if state.active.is_some() {
            return Err("Articles are generating. Wait for the current tasks to finish or cancel them before changing the library location.".into());
        }
        if state.updating {
            return Err("LinkRead is installing an update. Try changing the library location afterwards.".into());
        }
        if state.storage_changing {
            return Err("A library location switch is already in progress.".into());
        }
        if state.exiting {
            return Err("The app is quitting".into());
        }
        state.storage_changing = true;
        Ok(StorageChangeGuard { generation: self })
    }

    pub fn updating(&self) -> bool {
        lock_unpoisoned(&self.0).updating
    }

    #[cfg(test)]
    pub fn begin(&self, request_id: &str) -> AppResult<()> {
        self.begin_with_source(request_id, None)
    }

    pub fn begin_with_source(
        &self,
        request_id: &str,
        source_key: Option<String>,
    ) -> AppResult<()> {
        validate_request_id(request_id)?;
        let mut state = lock_unpoisoned(&self.0);
        if let Some(index) = state
            .cancelled_requests
            .iter()
            .position(|id| id == request_id)
        {
            state.cancelled_requests.remove(index);
            remember_request(&mut state.finished_requests, request_id);
            return Err("Generation cancelled".into());
        }
        if state.finished_requests.iter().any(|id| id == request_id) {
            return Err("This generation task already finished. Start a new generation.".into());
        }
        if state.active.is_some() {
            return Err("An article is already being generated".into());
        }
        if state.exiting {
            return Err("Generation cancelled".into());
        }
        if state.updating {
            return Err("LinkRead is installing an update. Restart the app and try again.".into());
        }
        if state.storage_changing {
            return Err("Switching library location. Try generating again in a moment.".into());
        }
        state.active = Some(ActiveProcess {
            request_id: request_id.to_owned(),
            source_key,
            group: None,
            leader_status: None,
            cancel_deadline: None,
            cancel_notice: None,
        });
        Ok(())
    }

    pub fn spawn<'a>(
        &'a self,
        request_id: &'a str,
        command: &mut Command,
    ) -> AppResult<(GenerationChild<'a>, oneshot::Receiver<Instant>)> {
        let mut state = lock_unpoisoned(&self.0);
        let active = state
            .active
            .as_mut()
            .filter(|active| active.request_id == request_id)
            .ok_or_else(|| "Could not find the generation task being started".to_owned())?;
        if active.cancel_deadline.is_some() {
            return Err("Generation cancelled".into());
        }
        let (mut child, group) = platform::spawn_grouped(command)
            .map_err(|error| details("Could not start the LinkRead core", error))?;
        let stdin = child.stdin.take();
        let (notice, cancelled) = oneshot::channel();
        active.group = Some(group);
        active.cancel_notice = Some(notice);
        Ok((
            GenerationChild {
                generation: self,
                request_id,
                child,
                stdin,
            },
            cancelled,
        ))
    }

    pub fn try_reap(&self, request_id: &str, child: &mut Child) -> io::Result<Option<ExitStatus>> {
        let mut state = lock_unpoisoned(&self.0);
        let active = state
            .active
            .as_mut()
            .filter(|active| active.request_id == request_id)
            .ok_or_else(|| io::Error::other("generation is no longer active"))?;
        if active.cancel_deadline.is_some() {
            // If we already reaped an exited leader while a stubborn descendant remained,
            // wait only until the process group empties or the cancellation deadline fires.
            let status = match active.leader_status {
                Some(status) => Some(status),
                None => child.try_wait()?,
            };
            let Some(status) = status else {
                return Ok(None);
            };
            if active
                .group
                .as_ref()
                .is_some_and(ProcessGroupHandle::is_alive)
            {
                active.leader_status = Some(status);
                return Ok(None);
            }
            active.group = None;
            return Ok(Some(status));
        }
        let status = child.try_wait();
        if !matches!(status, Ok(None)) {
            active.group = None;
        }
        status
    }

    pub fn is_cancelling(&self, request_id: &str) -> bool {
        lock_unpoisoned(&self.0)
            .active
            .as_ref()
            .is_some_and(|active| active.request_id == request_id && active.cancel_deadline.is_some())
    }

    pub fn finish(&self, request_id: &str) -> bool {
        let mut state = lock_unpoisoned(&self.0);
        let cancelled = if state
            .active
            .as_ref()
            .is_some_and(|active| active.request_id == request_id)
        {
            state
                .active
                .take()
                .is_some_and(|active| active.cancel_deadline.is_some())
        } else {
            false
        };
        remember_request(&mut state.finished_requests, request_id);
        cancelled
    }

    pub fn cancel(&self, request_id: &str) -> AppResult<()> {
        self.cancel_with_grace(request_id, GENERATION_CANCEL_GRACE)
    }

    pub fn cancel_with_grace(&self, request_id: &str, grace: Duration) -> AppResult<()> {
        validate_request_id(request_id)?;
        let mut state = lock_unpoisoned(&self.0);
        if let Some(active) = state
            .active
            .as_mut()
            .filter(|active| active.request_id == request_id)
        {
            return stop_process(active, grace);
        }
        if !state.finished_requests.iter().any(|id| id == request_id) {
            // IPC scheduling may deliver cancellation before generate starts.
            remember_request(&mut state.cancelled_requests, request_id);
        }
        Ok(())
    }

    pub fn kill_owned_group(&self, request_id: &str, cancelled_only: bool) {
        let mut state = lock_unpoisoned(&self.0);
        if let Some(active) = state.active.as_mut().filter(|active| {
            active.request_id == request_id && (!cancelled_only || active.cancel_deadline.is_some())
        }) {
            if let Some(group) = active.group.take() {
                let _ = group.kill();
            }
        }
    }

    pub fn cancel_active_on_exit(&self, grace: Duration) {
        let pending = {
            let mut state = lock_unpoisoned(&self.0);
            state.exiting = true;
            state.active.as_mut().and_then(|active| {
                if stop_process(active, grace).is_err() {
                    mark_cancelled(active, grace);
                }
                active
                    .cancel_deadline
                    .map(|deadline| (active.request_id.clone(), deadline))
            })
        };
        if let Some((request_id, deadline)) = pending {
            while Instant::now() < deadline {
                let done = {
                    let state = lock_unpoisoned(&self.0);
                    !state
                        .active
                        .as_ref()
                        .filter(|active| active.request_id == request_id)
                        .and_then(|active| active.group.as_ref())
                        .is_some_and(ProcessGroupHandle::is_alive)
                };
                if done {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            self.kill_owned_group(&request_id, true);
        }
    }
}

fn validate_request_id(request_id: &str) -> AppResult<()> {
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("Invalid generation request ID".into());
    }
    Ok(())
}

fn remember_request(requests: &mut VecDeque<String>, request_id: &str) {
    if !requests.iter().any(|id| id == request_id) {
        requests.push_back(request_id.to_owned());
        if requests.len() > 64 {
            requests.pop_front();
        }
    }
}

fn mark_cancelled(active: &mut ActiveProcess, grace: Duration) {
    let deadline = Instant::now() + grace;
    active.cancel_deadline = Some(deadline);
    if let Some(notice) = active.cancel_notice.take() {
        let _ = notice.send(deadline);
    }
}

fn stop_process(active: &mut ActiveProcess, grace: Duration) -> AppResult<()> {
    if active.cancel_deadline.is_none() {
        if let Some(group) = &active.group {
            group
                .terminate()
                .map_err(|error| details("Could not cancel generation. Try again.", error))?;
        }
        mark_cancelled(active, grace);
    }
    Ok(())
}

pub fn tool_path(provider: &Provider, custom: &str) -> Option<PathBuf> {
    tool_path_in(provider.spec(), custom, command_paths(), home_dir())
}

pub(crate) fn tool_path_in(
    spec: &ToolSpec,
    custom: &str,
    search: Vec<PathBuf>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    if spec.kind == ToolKind::Api {
        return None;
    }
    if !custom.trim().is_empty() {
        let path = PathBuf::from(custom.trim());
        return executable_file(&path).then_some(path);
    }
    let mut directories = search;
    if let Some(home) = home {
        directories.extend(spec.search_dirs.iter().map(|dir| home.join(dir)));
    }
    for name in &spec.executables {
        for directory in &directories {
            if let Some(path) = platform::find_executable(directory, name) {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(windows)]
const SIDECAR_NAME: &str = "linkread-sidecar.exe";
#[cfg(not(windows))]
const SIDECAR_NAME: &str = "linkread-sidecar";

fn release_sidecar_path(exe: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    let onedir = exe
        .parent()
        .map(|parent| parent.join("resources/sidecar").join(SIDECAR_NAME));
    #[cfg(not(windows))]
    let onedir = exe
        .parent()
        .and_then(Path::parent)
        .map(|contents| contents.join("Resources/sidecar").join(SIDECAR_NAME));
    if let Some(candidate) = onedir.filter(|path| executable_file(path)) {
        return Some(candidate);
    }
    let flat = exe.with_file_name(SIDECAR_NAME);
    executable_file(&flat).then_some(flat)
}

pub fn sidecar(locations: &Locations) -> AppResult<Command> {
    let mut command = if cfg!(debug_assertions) {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let venv_python = if cfg!(windows) {
            ".venv/Scripts/python.exe"
        } else {
            ".venv/bin/python"
        };
        let python =
            env::var_os("LINKREAD_PYTHON").map_or_else(|| root.join(venv_python), PathBuf::from);
        if executable_file(&python) {
            let mut command = std::process::Command::new(python);
            command
                .args(["-m", "linkread_desktop.desktop"])
                .env("PYTHONPATH", root.join("src"));
            command
        } else {
            let path = root
                .join("desktop/src-tauri/resources/sidecar")
                .join(SIDECAR_NAME);
            if !cfg!(windows) || !executable_file(&path) {
                return Err("The LinkRead Python environment was not found. Create the repository's .venv or configure LINKREAD_PYTHON".into());
            }
            std::process::Command::new(path)
        }
    } else {
        let exe = env::current_exe().map_err(|error| details("Could not find the LinkRead app path", error))?;
        let Some(path) = release_sidecar_path(&exe) else {
            return Err(
                "The app is missing its bundled LinkRead core. Use the full LinkRead installation"
                    .into(),
            );
        };
        let mut command = std::process::Command::new(path);
        command.env_remove("PYTHONPATH").env_remove("PYTHONHOME");
        command
    };
    if let Ok(path) = env::join_paths(command_paths()) {
        command.env("PATH", path);
    }
    let library = locations.library();
    let cache_dir = crate::storage_location::cache_dir_for(&locations.data, &library);
    command
        .args([
            OsString::from("--library"),
            library.into_os_string(),
            OsString::from("--cache-dir"),
            cache_dir.into_os_string(),
        ])
        .current_dir(&locations.data)
        .env_remove("LINKREAD_API_TOKEN")
        .env_remove("LINKREAD_ASR_TOKEN")
        .env("PYTHONUTF8", "1")
        .env("LINKREAD_WATCH_PARENT", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    platform::configure_std_command(&mut command);
    Ok(Command::from(command))
}

/// A packaged sidecar may start workers which outlive the direct child.
pub struct QueryProcessGroup(Option<Arc<ProcessGroupHandle>>);

impl QueryProcessGroup {
    pub fn new(group: ProcessGroupHandle) -> Self {
        Self(Some(Arc::new(group)))
    }

    pub fn disarm(&mut self) {
        self.0.take();
    }
}

impl Drop for QueryProcessGroup {
    fn drop(&mut self) {
        if let Some(group) = &self.0 {
            let _ = group.kill();
        }
    }
}

pub struct TrackedQueryGroup<'a> {
    group: QueryProcessGroup,
    pid: Option<u32>,
    registry: Option<&'a ActiveQueries>,
    stdin: Option<ChildStdin>,
}

impl<'a> TrackedQueryGroup<'a> {
    fn new(
        group: ProcessGroupHandle,
        pid: Option<u32>,
        registry: Option<&'a ActiveQueries>,
        stdin: Option<ChildStdin>,
    ) -> Self {
        let group = QueryProcessGroup::new(group);
        if let (Some(pid), Some(active), Some(handle)) = (pid, registry, &group.0) {
            lock_unpoisoned(&active.0).insert(pid, Arc::clone(handle));
        }
        Self {
            group,
            pid,
            registry,
            stdin,
        }
    }

    fn disarm(&mut self) {
        self.stdin.take();
        self.group.disarm();
    }
}

impl Drop for TrackedQueryGroup<'_> {
    fn drop(&mut self) {
        self.stdin.take();
        if let (Some(pid), Some(active)) = (self.pid, self.registry) {
            lock_unpoisoned(&active.0).remove(&pid);
        }
    }
}

pub enum QueryOutputError {
    Timeout,
    Oversized,
    Start(io::Error),
}

pub async fn run_command_output<'a>(
    mut command: Command,
    deadline: Duration,
    registry: Option<&'a ActiveQueries>,
) -> Result<(ExitStatus, Vec<u8>, TrackedQueryGroup<'a>), QueryOutputError> {
    let (mut child, group) =
        platform::spawn_grouped(&mut command).map_err(QueryOutputError::Start)?;
    let stdin = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| QueryOutputError::Start(io::Error::other("missing stdout pipe")))?;
    let mut guard = TrackedQueryGroup::new(group, child.id(), registry, stdin);
    let result = tokio::time::timeout(deadline, async {
        let mut bytes = Vec::new();
        stdout
            .take(MAX_SIDECAR_STDOUT + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(QueryOutputError::Start)?;
        if bytes.len() as u64 > MAX_SIDECAR_STDOUT {
            return Err(QueryOutputError::Oversized);
        }
        let status = child.wait().await.map_err(QueryOutputError::Start)?;
        Ok((status, bytes))
    })
    .await
    .map_err(|_| QueryOutputError::Timeout)??;
    // Close parent-death stdin once child has exited, while keeping the process-group
    // kill guard armed until the caller finishes validating status and JSON output.
    guard.stdin.take();
    Ok((result.0, result.1, guard))
}

pub async fn run_sidecar_check(
    command: Command,
    deadline: Duration,
    registry: Option<&ActiveQueries>,
    timeout_message: &str,
    start_error: &str,
    invalid_output_error: &str,
    fallback_error: &str,
    success_message: &str,
) -> AppResult<crate::types::ApiConnectionCheck> {
    let (status, stdout, mut guard) = run_command_output(command, deadline, registry)
        .await
        .map_err(|error| match error {
            QueryOutputError::Timeout => timeout_message.to_owned(),
            QueryOutputError::Oversized => invalid_output_error.to_owned(),
            QueryOutputError::Start(_) => start_error.to_owned(),
        })?;
    let event: serde_json::Value =
        serde_json::from_slice(&stdout).map_err(|_| invalid_output_error.to_owned())?;
    if !status.success() || event["type"] != "connection" || event["ok"] != true {
        return Err(event["message"]
            .as_str()
            .unwrap_or(fallback_error)
            .to_owned());
    }
    guard.disarm();
    Ok(crate::types::ApiConnectionCheck {
        ok: true,
        message: success_message.into(),
    })
}

pub async fn query_tracked<T: DeserializeOwned>(
    locations: &Locations,
    args: &[&str],
    deadline: Duration,
    timeout_message: &str,
    registry: Option<&ActiveQueries>,
) -> AppResult<T> {
    let mut command = sidecar(locations)?;
    command.args(args);
    query_command_tracked(command, deadline, timeout_message, registry).await
}

pub async fn search_saved_library(
    locations: &Locations,
    query: String,
    limit: Option<u32>,
) -> AppResult<LibrarySearchResult> {
    let query: String = query.trim().chars().take(200).collect();
    if query.contains('\0') {
        return Err("The search query contains an invalid character.".into());
    }
    if query.is_empty() {
        return Ok(LibrarySearchResult {
            query,
            hits: Vec::new(),
        });
    }
    let library = locations.library();
    let query_arg = format!("--query={query}");
    let limit = limit.unwrap_or(30).clamp(1, 50).to_string();
    let result = query_tracked(
        locations,
        &["search-library", &query_arg, "--limit", &limit],
        Duration::from_secs(30),
        "Searching the library timed out. Try again.",
        Some(&locations.search_queries),
    )
    .await;
    if locations.library() != library {
        return Ok(LibrarySearchResult {
            query,
            hits: Vec::new(),
        });
    }
    result
}

pub async fn user_highlights_query<T: DeserializeOwned>(
    locations: &Locations,
    registry: &ActiveQueries,
    action: &str,
    id: &str,
    highlight_id: Option<&str>,
    payload: Option<serde_json::Value>,
) -> AppResult<T> {
    let mut command = sidecar(locations)?;
    command.arg(action);
    let _temporary = if let Some(payload) = payload {
        let cache = locations.cache_dir();
        if crate::platform::is_symlink_or_reparse(&cache) {
            return Err("The local cache folder is unavailable".into());
        }
        let payload_error = |_| "Could not save the temporary highlight data".to_owned();
        fs::create_dir_all(&cache).map_err(payload_error)?;
        // NamedTempFile uses private POSIX permissions and inherits the cache ACL on Windows.
        let mut file = tempfile::NamedTempFile::new_in(cache).map_err(payload_error)?;
        serde_json::to_writer(&mut file, &payload)
            .map_err(|_| "Could not encode the highlight data".to_owned())?;
        file.flush().map_err(payload_error)?;
        command.arg("--payload-file").arg(file.path());
        Some(file)
    } else {
        None
    };
    command.args(["--", id]);
    if let Some(highlight_id) = highlight_id {
        if highlight_id.is_empty() || highlight_id.len() > 64
            || !highlight_id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
        {
            return Err("The highlight ID is invalid".into());
        }
        command.arg(highlight_id);
    }
    query_command_tracked(command, Duration::from_secs(30),
        "Reading or saving article highlights timed out. Try again.", Some(registry)).await
}

#[cfg(all(test, unix))]
pub async fn query_command<T: DeserializeOwned>(
    command: Command,
    deadline: Duration,
    timeout_message: &str,
) -> AppResult<T> {
    query_command_tracked(command, deadline, timeout_message, None).await
}

pub async fn query_command_tracked<T: DeserializeOwned>(
    command: Command,
    deadline: Duration,
    timeout_message: &str,
    registry: Option<&ActiveQueries>,
) -> AppResult<T> {
    let (status, stdout, mut guard) = run_command_output(command, deadline, registry)
        .await
        .map_err(|error| match error {
            QueryOutputError::Timeout => timeout_message.to_owned(),
            QueryOutputError::Oversized => "Could not read the library (its output exceeded the limit)".to_owned(),
            QueryOutputError::Start(inner) => details("Could not start the LinkRead core", inner),
        })?;
    if !status.success() {
        if let Ok(SidecarEvent::Error { message, .. }) = serde_json::from_slice(&stdout) {
            return Err(message);
        }
        return Err("The LinkRead core exited early. Try again.".into());
    }
    let response = serde_json::from_slice(&stdout).map_err(|error| details("Could not read the library", error))?;
    guard.disarm();
    Ok(response)
}

pub async fn run_youtube_cookie_test(
    command: Command,
    deadline: Duration,
    timeout_message: &str,
    registry: Option<&ActiveQueries>,
) -> AppResult<crate::types::YoutubeCookieTestResult> {
    let (status, stdout, mut guard) = run_command_output(command, deadline, registry)
        .await
        .map_err(|error| match error {
            QueryOutputError::Timeout => timeout_message.to_owned(),
            QueryOutputError::Oversized => "Could not read the library (its output exceeded the limit)".to_owned(),
            QueryOutputError::Start(inner) => details("Could not start the LinkRead core", inner),
        })?;
    if !status.success() {
        if let Ok(SidecarEvent::Error { message, code, .. }) = serde_json::from_slice(&stdout) {
            guard.disarm();
            return Ok(crate::types::YoutubeCookieTestResult {
                ok: false,
                message,
                code,
                is_dev: cfg!(debug_assertions),
            });
        }
        return Err("The LinkRead core exited early. Try again.".into());
    }
    let check: crate::types::ApiConnectionCheck =
        serde_json::from_slice(&stdout).map_err(|error| details("Could not read the library", error))?;
    guard.disarm();
    Ok(crate::types::YoutubeCookieTestResult {
        ok: check.ok,
        message: check.message,
        code: None,
        is_dev: cfg!(debug_assertions),
    })
}

pub async fn query_command_detailed<T: DeserializeOwned>(
    command: Command,
    deadline: Duration,
    timeout_message: &str,
    registry: Option<&ActiveQueries>,
) -> GenerationResult<T> {
    let (status, stdout, mut guard) = run_command_output(command, deadline, registry)
        .await
        .map_err(|error| match error {
            QueryOutputError::Timeout => GenerationFailure {
                message: timeout_message.to_owned(),
                code: "source_timeout".into(),
                stage: Some("extract".into()),
                retryable: true,
                action: "retry".into(),
            },
            QueryOutputError::Oversized => GenerationFailure::core("Could not read the subtitle result (its output exceeded the limit)".into()),
            QueryOutputError::Start(inner) => {
                GenerationFailure::core(details("Could not start the LinkRead core", inner))
            }
        })?;
    if !status.success() {
        if let Ok(SidecarEvent::Error {
            message,
            code,
            stage,
            retryable,
            action,
        }) = serde_json::from_slice(&stdout)
        {
            return Err(GenerationFailure {
                message,
                code: code.unwrap_or_else(|| "extraction_failed".into()),
                stage,
                retryable: retryable.unwrap_or(false),
                action: action.unwrap_or_else(|| "source".into()),
            });
        }
        return Err(GenerationFailure::core("The LinkRead core exited early. Try again.".into()));
    }
    let response = serde_json::from_slice(&stdout)
        .map_err(|error| GenerationFailure::core(details("Could not read the subtitle result", error)))?;
    guard.disarm();
    Ok(response)
}

#[cfg(test)]
pub fn configure_generation(
    command: Command,
    locations: &Locations,
    source: &str,
    provider: Provider,
    executable: &str,
    base_url: Option<&str>,
    model: Option<&str>,
    replace: bool,
    local_file: bool,
    asr: Option<&AsrOptions>,
) -> AppResult<Command> {
    configure_generation_with_resume(
        command,
        locations,
        source,
        &provider,
        executable,
        base_url,
        model,
        None,
        replace,
        local_file,
        asr,
        None,
        None,
        None,
    )
}

pub fn configure_generation_with_resume(
    mut command: Command,
    locations: &Locations,
    source: &str,
    provider: &Provider,
    executable: &str,
    base_url: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    replace: bool,
    local_file: bool,
    asr: Option<&AsrOptions>,
    resume_preview: Option<&str>,
    page_language: Option<&str>,
    youtube_cookies: Option<&YoutubeCookieOptions>,
) -> AppResult<Command> {
    let source = if local_file {
        if resume_preview.is_none() {
            subtitle_file(Path::new(source))?;
        }
        source.to_owned()
    } else {
        video_url(source)?.to_string()
    };
    let tool = validated_provider_tool(provider, executable)?;
    command.args(["generate", "--provider", provider.id()]);
    if let Some(language) = page_language {
        if !matches!(language, "original" | "en" | "zh-CN") {
            return Err("Unsupported generated page language".into());
        }
        command.args(["--page-language", language]);
    }
    if let Some(id) = resume_preview {
        preview_id(id)?;
        command.args(["--resume-preview", id]);
    }
    if replace {
        command.arg("--replace");
    }
    if local_file {
        command.arg("--local-file");
    }
    if !local_file && resume_preview.is_none() {
        for arg in youtube_cookie_args(&source, youtube_cookies)? {
            command.arg(arg);
        }
    }
    if let Some(config) = asr.filter(|config| config.enabled && !local_file) {
        let asr_url = config.validate()?;
        command.args([
            "--asr",
            "--asr-base-url",
            asr_url.as_str(),
            "--asr-model",
            &config.model,
        ]);
        command
            .arg("--asr-max-minutes")
            .arg(config.max_minutes.to_string());
        command
            .arg("--asr-chunk-minutes")
            .arg(config.chunk_minutes.to_string());
        if !config.ffmpeg_path.is_empty() {
            command.args(["--ffmpeg-path", &config.ffmpeg_path]);
        }
        command.env("LINKREAD_ASR_TOKEN", config.token(locations)?.unwrap_or_default());
    }
    configure_provider_options(&mut command, locations, provider, tool, base_url, model, reasoning_effort)?;
    command.arg("--").arg(source.as_str());
    Ok(command)
}

fn validated_provider_tool(provider: &Provider, executable: &str) -> AppResult<Option<PathBuf>> {
    let tool = tool_path(provider, executable);
    if !provider.is_api() && !executable.trim().is_empty() && tool.is_none() {
        return Err("The selected AI executable cannot run. Check its path in Settings".into());
    }
    Ok(tool)
}

fn configure_provider_options(
    command: &mut Command,
    locations: &Locations,
    provider: &Provider,
    tool: Option<PathBuf>,
    base_url: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
) -> AppResult<()> {
    let mut paths = command_paths();
    if provider.is_api() {
        let base = base_url.unwrap_or("").trim();
        let (parsed_base, loopback) = validated_api_base_url(base)?;
        let model = model.unwrap_or("").trim();
        if model.is_empty() || model.len() > 256 || model.chars().any(char::is_control) {
            return Err("Enter the model name in Settings first".into());
        }
        let token = credentials::load(&locations.data)?;
        let resolved_token = match token {
            Some(value) => value,
            None if loopback => String::new(),
            None => return Err("Enter the API token in Settings first".into()),
        };
        command.args(["--base-url", parsed_base.as_str(), "--model", model]);
        if !resolved_token.is_empty() {
            command.env("LINKREAD_API_TOKEN", resolved_token);
        }
    } else {
        if let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) {
            if !crate::cli_models::valid_cli_model(model) {
                return Err("Enter a valid model name in Settings".into());
            }
            command.args(["--model", model]);
        }
        if let Some(effort) = reasoning_effort.map(str::trim).filter(|e| !e.is_empty()) {
            if !crate::cli_models::valid_reasoning_effort(provider, effort) {
                return Err("Unsupported effort level. Select another one in Settings".into());
            }
            command.args(["--reasoning-effort", effort]);
        }
    }
    if let Some(path) = tool {
        paths.insert(
            0,
            path.parent()
                .expect("absolute executable path")
                .to_path_buf(),
        );
        command.arg("--executable").arg(path);
    }
    let path = env::join_paths(paths)
        .map_err(|error| details("Could not configure the AI tool search paths", error))?;
    command.env("PATH", path);
    Ok(())
}

pub fn article_chat_command(
    locations: &Locations,
    id: &str,
    payload: &Path,
    provider: &Provider,
    executable: &str,
    base_url: &str,
    model: &str,
    reasoning_effort: Option<&str>,
    language: &str,
    stream: bool,
) -> GenerationResult<Command> {
    let mut command = sidecar(locations)
        .map_err(|error| GenerationFailure::context(error, "core_setup", "setup"))?;
    command.args([
        "article-chat-ask",
        "--provider",
        provider.id(),
        "--language",
        language,
    ]);
    let tool = validated_provider_tool(provider, executable)
        .map_err(|error| GenerationFailure::context(error, "configuration", "settings"))?;
    configure_provider_options(
        &mut command,
        locations,
        provider,
        tool,
        Some(base_url),
        Some(model),
        reasoning_effort,
    )
    .map_err(|error| GenerationFailure::context(error, "configuration", "settings"))?;
    if stream {
        command.arg("--stream");
    }
    command.arg("--payload-file").arg(payload).arg("--").arg(id);
    Ok(command)
}

async fn read_article_chat_output(
    stdout: impl AsyncRead + Unpin,
    mut on_delta: impl FnMut(ArticleChatDelta),
) -> io::Result<Option<serde_json::Value>> {
    const OUTPUT_LIMIT: u64 = 5 * 1024 * 1024;
    let mut reader = BufReader::new(stdout.take(OUTPUT_LIMIT + 1));
    let mut line = Vec::new();
    let mut total = 0;
    let mut terminal = None;
    loop {
        let count = reader.read_until(b'\n', &mut line).await?;
        if count == 0 {
            return Ok(terminal);
        }
        total += count as u64;
        if total > OUTPUT_LIMIT {
            return Err(io::Error::other("article conversation output exceeds its limit"));
        }
        if !line.iter().all(u8::is_ascii_whitespace) {
            let event: serde_json::Value = serde_json::from_slice(&line)?;
            match event["type"].as_str() {
                Some("article_chat_delta") if terminal.is_none() => {
                    if let Some(text) = event["text"].as_str() {
                        on_delta(ArticleChatDelta { text: text.into() });
                    }
                }
                Some("article_chat_answer" | "error") if terminal.is_none() => terminal = Some(event),
                _ => return Err(io::ErrorKind::InvalidData.into()),
            }
        }
        line.clear();
    }
}

pub async fn run_article_chat(
    request: &ArticleChatRequest<'_>,
    command: &mut Command,
    on_delta: Option<Channel<ArticleChatDelta>>,
) -> GenerationResult<ArticleChatAnswer> {
    // Allow one corrective retry of the 180-second Python provider call plus startup.
    const DEADLINE: Duration = Duration::from_secs(400);
    let (mut process, cancelled) = request.spawn(command)?;
    let mut cancelled = Some(cancelled);
    let output = {
        let mut work = pin!(async {
            let stdout = process.child.stdout.take().expect("piped stdout");
            let event = read_article_chat_output(stdout, |delta| {
                if let Some(channel) = &on_delta {
                    if !request.is_cancelled() {
                        let _ = channel.send(delta);
                    }
                }
            })
            .await?;
            loop {
                if let Some(status) = request.try_reap(&mut process.child)? {
                    return Ok((status, event));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        let first = tokio::time::timeout(
            DEADLINE,
            poll_fn(|cx| {
                if let Some(notice) = cancelled.as_mut() {
                    match pin!(notice).poll(cx) {
                        Poll::Ready(Ok(deadline)) => return Poll::Ready(Err(deadline)),
                        Poll::Ready(Err(_)) => cancelled = None,
                        Poll::Pending => {}
                    }
                }
                work.as_mut().poll(cx).map(Ok)
            }),
        )
        .await;
        match first {
            Ok(Ok(output)) => output,
            Ok(Err(deadline)) => {
                match tokio::time::timeout_at(deadline.into(), work.as_mut()).await {
                    Ok(output) => output,
                    Err(_) => Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "article question cancelled",
                    )),
                }
            }
            Err(_) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "article question timed out",
            )),
        }
    };
    let (status, event) = match output {
        Ok(output) => output,
        Err(_) if request.is_cancelled() => {
            request.kill_group();
            let _ = tokio::time::timeout(Duration::from_secs(1), process.child.wait()).await;
            return Err(chat_cancelled());
        }
        Err(error) if error.kind() == io::ErrorKind::TimedOut => {
            return Err(GenerationFailure::context(
                "The article question timed out. Try again.".into(),
                "model_timeout",
                "retry",
            ));
        }
        Err(_) => {
            return Err(GenerationFailure::core(
                "Could not read the article answer. Try again.".into(),
            ))
        }
    };
    if status.success() {
        return event
            .and_then(|value| serde_json::from_value(value).ok())
            .ok_or_else(|| {
                GenerationFailure::core("Could not read the article answer. Try again.".into())
            });
    }
    if request.is_cancelled() {
        return Err(chat_cancelled());
    }
    if let Some(SidecarEvent::Error {
        message,
        code,
        stage,
        retryable,
        action,
    }) = event.and_then(|value| serde_json::from_value(value).ok())
    {
        return Err(GenerationFailure {
            message,
            code: code.unwrap_or_else(|| "article_chat_failed".into()),
            stage,
            retryable: retryable.unwrap_or(true),
            action: action.unwrap_or_else(|| "retry".into()),
        });
    }
    Err(GenerationFailure::core(
        "The LinkRead core exited before answering. Try again.".into(),
    ))
}

pub fn generation_command(
    locations: &Locations,
    source: &str,
    provider: &Provider,
    executable: &str,
    base_url: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    replace: bool,
    local_file: bool,
    asr: Option<&AsrOptions>,
    resume_preview: Option<&str>,
    page_language: Option<&str>,
    youtube_cookies: Option<&YoutubeCookieOptions>,
) -> GenerationResult<Command> {
    if let Some(id) = resume_preview {
        preview_id(id).map_err(|e| GenerationFailure::context(e, "source", "source"))?;
    }
    if local_file {
        if resume_preview.is_none() {
            subtitle_file(Path::new(source))
                .map_err(|e| GenerationFailure::context(e, "source", "source"))?;
        } else if !Path::new(source).is_absolute() {
            return Err(GenerationFailure::context(
                "The original subtitle path is invalid".into(),
                "source",
                "source",
            ));
        }
    } else {
        video_url(source).map_err(|e| GenerationFailure::context(e, "source", "source"))?;
    }
    let command = sidecar(locations).map_err(|e| GenerationFailure::context(e, "core_setup", "setup"))?;
    configure_generation_with_resume(
        command,
        locations,
        source,
        provider,
        executable,
        base_url,
        model,
        reasoning_effort,
        replace,
        local_file,
        asr,
        resume_preview,
        page_language,
        youtube_cookies,
    )
    .map_err(|e| GenerationFailure::context(e, "configuration", "settings"))
}

pub async fn run_generation(
    state: &Generation,
    request_id: &str,
    command: &mut Command,
    progress: Channel<Progress>,
) -> GenerationResult<Article> {
    let (mut process, cancelled) = state
        .spawn(request_id, command)
        .map_err(GenerationFailure::core)?;
    let mut cancelled = Some(cancelled);
    let completed = {
        let mut work = pin!(async {
            let result = generation_result(&mut process.child, progress).await;
            let status = loop {
                match state.try_reap(request_id, &mut process.child) {
                    Ok(None) => tokio::time::sleep(Duration::from_millis(20)).await,
                    Ok(Some(status)) => break Ok(status),
                    Err(error) => break Err(error),
                }
            };
            (result, status)
        });
        let first = poll_fn(|cx| {
            if let Some(notice) = cancelled.as_mut() {
                match pin!(notice).poll(cx) {
                    Poll::Ready(Ok(deadline)) => return Poll::Ready(Err(deadline)),
                    Poll::Ready(Err(_)) => cancelled = None,
                    Poll::Pending => {}
                }
            }
            work.as_mut().poll(cx).map(Ok)
        })
        .await;
        match first {
            Ok(completed) => Some(completed),
            Err(deadline) => tokio::time::timeout_at(deadline.into(), work.as_mut())
                .await
                .ok(),
        }
    };
    let Some((result, status)) = completed else {
        process.stdin.take();
        state.kill_owned_group(request_id, true);
        let _ = tokio::time::timeout(Duration::from_secs(1), process.child.wait()).await;
        return Err(GenerationFailure::cancelled());
    };
    process.stdin.take();
    if state.is_cancelling(request_id) {
        return Err(GenerationFailure::cancelled());
    }
    let article = result?;
    if !status
        .map_err(|error| GenerationFailure::core(details("Could not read the LinkRead exit status", error)))?
        .success()
    {
        return Err(GenerationFailure::core("The LinkRead core exited unexpectedly. Try again.".into()));
    }
    Ok(article)
}

async fn generation_result(
    child: &mut Child,
    channel: Channel<Progress>,
) -> GenerationResult<Article> {
    let stdout = child.stdout.take().expect("piped stdout");
    let mut lines = BufReader::new(stdout).lines();
    let mut result = Err(GenerationFailure::core(
        "The LinkRead core exited early. Try again.".to_owned(),
    ));
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => match serde_json::from_str::<SidecarEvent>(&line) {
                Ok(SidecarEvent::Progress { progress }) => {
                    let _ = channel.send(progress);
                }
                Ok(SidecarEvent::Error {
                    message,
                    code,
                    stage,
                    retryable,
                    action,
                }) => {
                    result = Err(GenerationFailure {
                        message,
                        code: code.unwrap_or_else(|| "unknown".into()),
                        stage,
                        retryable: retryable.unwrap_or(true),
                        action: action.unwrap_or_else(|| "retry".into()),
                    })
                }
                Ok(SidecarEvent::Completed { article }) => result = Ok(article),
                Err(error) => {
                    result = Err(GenerationFailure::core(details("Could not read generation events", error)))
                }
            },
            Ok(None) => return result,
            Err(error) => {
                return Err(GenerationFailure::core(details("Could not read the LinkRead output", error)))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn article_chat_reserves_requests_by_article_and_enforces_global_cap() {
        let chats = ArticleChatProcesses::default();
        let first = chats.begin("first", "a").unwrap();
        assert!(chats.has_active_for_article("a"));
        assert!(
            matches!(chats.begin("duplicate", "a"), Err(error) if error.code == "article_chat_busy")
        );
        assert!(
            matches!(chats.begin("first", "b"), Err(error) if error.code == "article_chat_request_duplicate")
        );
        assert!(chats.begin_mutation("a").is_err());
        assert!(chats.begin_library_change().is_err());
        let second = chats.begin("second", "b").unwrap();
        assert!(
            matches!(chats.begin("third", "c"), Err(error) if error.code == "article_chat_busy")
        );
        drop(first);
        let mutation = chats.begin_mutation("a").unwrap();
        assert!(matches!(chats.begin("new", "a"), Err(error) if error.code == "article_chat_busy"));
        drop(mutation);
        let third = chats.begin("third", "c").unwrap();
        assert!(!chats.has_active_for_article("a"));
        drop((second, third));
        let storage_change = chats.begin_library_change().unwrap();
        assert!(chats.begin("new", "a").is_err());
        assert!(chats.begin_mutation("a").is_err());
        drop(storage_change);
        assert!(chats.begin("new", "a").is_ok());
    }

    #[test]
    fn article_chat_honors_pre_cancellation_and_bounds_request_history() {
        let chats = ArticleChatProcesses::default();
        chats.cancel("earlier").unwrap();
        assert!(matches!(chats.begin("earlier", "a"), Err(error) if error.code == "cancelled"));
        let active = chats.begin("active", "a").unwrap();
        chats.cancel("active").unwrap();
        assert!(active.is_cancelled());
        drop(active);
        chats.cancel("active").unwrap();
        assert!(!lock_unpoisoned(&chats.0)
            .cancelled_requests
            .iter()
            .any(|id| id == "active"));

        for i in 0..70 {
            chats.cancel(&format!("not-started-{i}")).unwrap();
            drop(chats.begin(&format!("finished-{i}"), "a").unwrap());
        }
        let state = lock_unpoisoned(&chats.0);
        assert_eq!(state.finished_requests.len(), 64);
        assert_eq!(state.cancelled_requests.len(), 64);
    }

    #[cfg(unix)]
    #[test]
    fn article_chat_forwards_delta_before_the_sidecar_can_finish() {
        tauri::async_runtime::block_on(async {
            let chats = ArticleChatProcesses::default();
            let request = chats.begin("stream", "article").unwrap();
            let temp = tempfile::tempdir().unwrap();
            let ready = temp.path().join("received");
            let mut command = Command::new("/bin/sh");
            command.args([
                "-c",
                r#"printf '%s\n' '{"type":"article_chat_delta","text":"Live text"}'
                while [ ! -f "$1" ]; do sleep 0.01; done
                printf '%s\n' '{"type":"article_chat_answer","articleId":"article","messages":[],"suggestedQuestions":[],"userMessage":{"id":"user","role":"user","content":"Question","created_at":1,"citations":[],"follow_ups":[]},"assistantMessage":{"id":"assistant","role":"assistant","content":"Final response","created_at":2,"citations":[],"follow_ups":[]}}'"#,
                "test-chat",
            ]).arg(&ready);
            let received = ready.clone();
            let channel = Channel::new(move |message| {
                let tauri::ipc::InvokeResponseBody::Json(json) = message else {
                    panic!("expected a JSON delta");
                };
                assert_eq!(serde_json::from_str::<serde_json::Value>(&json).unwrap()["text"], "Live text");
                fs::write(&received, []).unwrap();
                Ok(())
            });
            let answer = tokio::time::timeout(Duration::from_secs(3), run_article_chat(&request, &mut command, Some(channel)))
                .await
                .expect("the sidecar waited for the delta to be forwarded");
            assert_eq!(answer.unwrap().assistant_message.content, "Final response");
            assert!(ready.is_file());
        });
    }

    #[cfg(unix)]
    #[test]
    fn article_chat_stop_escalates_when_process_group_ignores_sigterm() {
        tauri::async_runtime::block_on(async {
            let chats = ArticleChatProcesses::default();
            let request = chats.begin("request", "article").unwrap();
            let temp = tempfile::tempdir().unwrap();
            let ready = temp.path().join("ready");
            let mut command = Command::new("/bin/sh");
            command.args([
                "-c",
                "test \"$LINKREAD_WATCH_PARENT\" = 1 || exit 2; trap '' TERM; : > \"$1\"; exec /bin/sleep 60",
                "test-chat",
            ]).arg(&ready);
            let mut answer = Box::pin(run_article_chat(&request, &mut command, None));
            poll_fn(|cx| match answer.as_mut().poll(cx) {
                Poll::Pending => Poll::Ready(()),
                Poll::Ready(_) => panic!("the chat exited before cancellation"),
            })
            .await;
            tokio::time::timeout(Duration::from_secs(3), async {
                while !ready.is_file() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            let pgid = lock_unpoisoned(&chats.0).active["request"]
                .group
                .as_ref()
                .unwrap()
                .pgid_for_test();
            chats
                .cancel_with_grace("request", Duration::from_millis(50))
                .unwrap();
            assert!(
                matches!(answer.await, Err(error) if error.code == "cancelled" && error.action == "cancelled")
            );
            assert!(!ProcessGroupHandle::from_pgid(pgid).is_alive());
            drop(request);
            assert!(!chats.has_active_for_article("article"));
        });
    }

    #[cfg(unix)]
    #[test]
    fn article_chat_exit_kills_all_process_groups_and_prevents_new_requests() {
        tauri::async_runtime::block_on(async {
            let chats = ArticleChatProcesses::default();
            let first = chats.begin("first", "a").unwrap();
            let second = chats.begin("second", "b").unwrap();
            let mut command = Command::new("/bin/sleep");
            command.arg("60");
            let (mut one, _) = first.spawn(&mut command).unwrap();
            let (mut two, _) = second.spawn(&mut command).unwrap();
            let one_pid = one.child.id().unwrap() as i32;
            let two_pid = two.child.id().unwrap() as i32;
            assert!(one._stdin.is_some() && two._stdin.is_some());
            chats.cancel_all_on_exit(Duration::ZERO);
            tokio::time::timeout(Duration::from_secs(2), async {
                assert!(!one.child.wait().await.unwrap().success());
                assert!(!two.child.wait().await.unwrap().success());
            })
            .await
            .unwrap();
            assert!(!ProcessGroupHandle::from_pgid(one_pid).is_alive());
            assert!(!ProcessGroupHandle::from_pgid(two_pid).is_alive());
            drop((one, two));
            drop((first, second));
            assert!(!chats.has_active_for_article("a") && !chats.has_active_for_article("b"));
            assert!(matches!(chats.begin("new", "c"), Err(error) if error.code == "cancelled"));
        });
    }

    #[test]
    fn article_chat_sidecar_messages_use_camel_case_at_the_ipc_boundary() {
        let response = serde_json::json!({
            "type": "article_chat",
            "articleId": "article",
            "suggestedQuestions": [],
            "hasAnalysis": true,
            "messages": [{
                "id": "local", "role": "assistant", "content": "Water [1].", "created_at": 1000,
                "context": {"kind": "selection", "label": "Water", "start_segment_index": 1},
                "citations": [{
                    "id": 1, "start_segment_index": 1, "end_segment_index": 2,
                    "start_ms": 1200, "end_ms": null, "time_label": "00:01", "quote": "Water",
                }],
                "follow_ups": ["What next?"], "context_mode": "windowed",
            }],
        });
        let state = serde_json::from_value::<crate::types::ArticleChatState>(response).unwrap();
        let ipc = serde_json::to_value(state).unwrap();
        let message = &ipc["messages"][0];
        assert_eq!(ipc["articleId"], "article");
        assert_eq!(message["contextMode"], "windowed");
        assert_eq!(message["context"]["startSegmentIndex"], 1);
        assert_eq!(message["citations"][0]["endSegmentIndex"], 2);
        assert_eq!(message["followUps"][0], "What next?");
        assert!(message.get("answerMode").is_none());
        assert!(message.get("usedCliTools").is_none());
    }

    #[test]
    fn user_highlight_round_trip_uses_camel_case() {
        let highlight = serde_json::json!({
            "id": "abcdef", "quote": "Selected words", "note": "Revisit this",
            "color": "rose", "startSegmentIndex": 2, "endSegmentIndex": null,
            "timeLabel": "00:12", "createdAt": 1000, "updatedAt": 2000,
        });
        let expected = serde_json::json!({
            "articleId": "archive", "highlight": highlight, "highlights": [highlight],
        });
        let mut wire = expected.clone();
        wire["type"] = serde_json::json!("user_highlights");
        let response: crate::types::UserHighlightMutation = serde_json::from_value(wire).unwrap();
        assert_eq!(response.highlight.color, crate::types::UserHighlightColor::Rose);
        assert_eq!(response.highlight, response.state.highlights[0]);
        assert_eq!(serde_json::to_value(response).unwrap(), expected);
    }

    #[test]
    fn article_chat_modes_round_trip_with_optional_tool_usage() {
        use crate::types::{ArticleChatMessage, ArticleChatMode};

        for (mode, name, used_cli_tools) in [
            (ArticleChatMode::Web, "web", true),
            (ArticleChatMode::Article, "article", false),
        ] {
            for (mode_field, tools_field) in [
                ("answer_mode", "used_cli_tools"),
                ("answerMode", "usedCliTools"),
            ] {
                let mut response = serde_json::json!({
                    "id": "local", "role": "assistant", "content": "Water.", "created_at": 1000,
                    "citations": [], "follow_ups": [],
                });
                response[mode_field] = name.into();
                response[tools_field] = used_cli_tools.into();
                let message = serde_json::from_value::<ArticleChatMessage>(response).unwrap();
                assert_eq!(message.answer_mode, Some(mode));
                assert_eq!(message.used_cli_tools, Some(used_cli_tools));
                let ipc = serde_json::to_value(message).unwrap();
                assert_eq!(ipc["answerMode"], name);
                assert_eq!(ipc["usedCliTools"], used_cli_tools);
            }
        }
        assert!(serde_json::from_value::<ArticleChatMode>("cli_tools".into()).is_err());
    }

    fn executable_at(path: &Path) {
        fs::write(path, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn tool_path_uses_search_dirs_and_tries_executable_names_in_order() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".toolx/bin");
        fs::create_dir_all(&bin).unwrap();
        executable_at(&bin.join(if cfg!(windows) { "toolx.exe" } else { "toolx" }));
        executable_at(&bin.join(if cfg!(windows) {
            "cursor-agent.exe"
        } else {
            "cursor-agent"
        }));
        executable_at(&bin.join(if cfg!(windows) { "agent.exe" } else { "agent" }));
        let registry = crate::tools::Registry::parse(
            r#"{"version":1,"tools":[
                {"id":"codex","kind":"cli","name":"Codex","executables":["codex"]},
                {"id":"claude","kind":"cli","name":"Claude Code","executables":["claude"]},
                {"id":"api","kind":"api","name":"API"},
                {"id":"tool-x","kind":"cli","name":"Tool X","executables":["toolx"],"searchDirs":[".toolx/bin"]},
                {"id":"cursor","kind":"cli","name":"Cursor","executables":["cursor-agent","agent"],"searchDirs":[".toolx/bin"]}]}"#,
        )
        .unwrap();
        let none = Vec::new();
        assert_eq!(
            tool_path_in(
                registry.get("tool-x").unwrap(),
                "",
                none.clone(),
                Some(home.path().to_path_buf())
            ),
            Some(bin.join(if cfg!(windows) { "toolx.exe" } else { "toolx" }))
        );
        assert_eq!(
            tool_path_in(
                registry.get("cursor").unwrap(),
                "",
                none.clone(),
                Some(home.path().to_path_buf())
            ),
            Some(bin.join(if cfg!(windows) {
                "cursor-agent.exe"
            } else {
                "cursor-agent"
            }))
        );
        assert_eq!(tool_path_in(registry.get("api").unwrap(), "", none.clone(), None), None);
        assert_eq!(tool_path_in(registry.get("tool-x").unwrap(), "", none, None), None);

        let custom = home.path().join(if cfg!(windows) {
            "chosen.exe"
        } else {
            "chosen"
        });
        executable_at(&custom);
        assert_eq!(
            tool_path_in(registry.get("tool-x").unwrap(), custom.to_str().unwrap(), Vec::new(), None),
            Some(custom)
        );
        assert_eq!(
            tool_path_in(registry.get("tool-x").unwrap(), "/nonexistent/toolx", Vec::new(), None),
            None
        );
    }
}

//! Crash recovery is driven by private lease records, never by a sweep of a
//! temporary prefix. Neither paths nor deletion targets come from a receipt.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Read, Seek, Write},
    path::{Path, PathBuf},
};

const STORE: &str = "isolated-tests";

fn invalid() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        "isolated test ownership could not be verified",
    )
}

pub(super) fn plain(path: &Path, directory: bool) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            // FILE_ATTRIBUTE_REPARSE_POINT
            return Err(invalid());
        }
    }
    if (directory && meta.is_dir()) || (!directory && meta.is_file()) {
        Ok(())
    } else {
        Err(invalid())
    }
}

fn private_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    fs::create_dir(path)
}

fn store(cache: &Path, workspace: Option<&Path>) -> io::Result<PathBuf> {
    if let Some(workspace) = workspace {
        // Refuse even creation of the cache parent inside a selected project.
        let ancestor = cache
            .ancestors()
            .find(|path| path.exists())
            .ok_or_else(invalid)?;
        if ancestor.canonicalize()?.starts_with(workspace) {
            return Err(invalid());
        }
        fs::create_dir_all(cache)?;
    }
    plain(cache, true)?;
    let root = cache.canonicalize()?.join(STORE);
    if let Some(workspace) = workspace {
        if root.starts_with(workspace) || workspace.starts_with(&root) {
            return Err(invalid());
        }
        match private_directory(&root) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
            result => result?,
        }
    }
    plain(&root, true)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if root.metadata()?.permissions().mode() & 0o077 != 0 {
            return Err(invalid());
        }
    }
    Ok(root)
}

fn read_record(mut file: &File) -> io::Result<String> {
    file.rewind()?;
    let mut record = String::new();
    file.take(128).read_to_string(&mut record)?;
    Ok(record)
}

fn same_lease(path: &Path, held: &File) -> io::Result<bool> {
    plain(path, false)?;
    Ok(identity(&path.metadata()?)? == identity(&held.metadata()?)?)
}

fn identity(meta: &fs::Metadata) -> io::Result<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!("{:016x}{:016x}", meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let created = meta
            .created()?
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| invalid())?;
        Ok(format!("{:032x}", created.as_nanos()))
    }
}

fn is_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn nonce() -> String {
    format!("{:032x}", rand::random::<u128>())
}

pub(super) struct Scratch {
    pub path: PathBuf,
    lease_path: PathBuf,
    lock: File,
    record: String,
    finished: bool,
}

impl Scratch {
    #[cfg(unix)]
    pub(super) fn inherit_activity(&self, process: &mut std::process::Command) -> io::Result<()> {
        use std::os::unix::{io::AsRawFd, process::CommandExt};
        extern "C" {
            fn dup(fd: std::os::raw::c_int) -> std::os::raw::c_int;
        }
        let owner = File::open(self.path.with_file_name(".owner"))?;
        owner.try_lock_shared().map_err(io::Error::from)?;
        // After a MAIN crash the shell still owns the shared lock. dup is
        // async-signal-safe and creates a descriptor without FD_CLOEXEC.
        unsafe {
            process.pre_exec(move || {
                if dup(owner.as_raw_fd()) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Ok(())
    }

    pub fn create(cache: &Path, workspace: &Path) -> io::Result<Self> {
        let root = store(cache, Some(workspace))?;
        let id = nonce();
        let path = root.join(&id);
        let lease_path = root.join(format!("{id}.lease"));
        let mut lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&lease_path)?;
        lock.try_lock().map_err(io::Error::from)?;
        let record = format!("MAIN/isolated/v1/{id}/{}", nonce());
        // Never stage a byte until a complete pair of ownership records exists.
        lock.write_all(record.as_bytes())?;
        if let Err(error) = private_directory(&path) {
            let _ = fs::remove_file(lease_path);
            return Err(error);
        }
        let payload = path.join("payload");
        fs::create_dir(&payload)?;
        let owner = format!("{record}/{}", identity(&payload.metadata()?)?);
        let marker = path.join(".owner");
        if let Err(error) =
            File::create_new(&marker).and_then(|mut f| f.write_all(owner.as_bytes()))
        {
            let _ = fs::remove_dir(payload);
            let _ = fs::remove_dir(&path);
            let _ = fs::remove_file(lease_path);
            return Err(error);
        }
        Ok(Self {
            path: payload,
            lease_path,
            lock,
            record,
            finished: false,
        })
    }

    pub fn cleanup_after_process(&mut self) -> io::Result<()> {
        // A killed descendant may still be releasing the inherited descriptor.
        // Only the running test waits, and only within the pipe-drain budget.
        let deadline = std::time::Instant::now() + crate::trusted_execution::PIPE_DRAIN_TIMEOUT;
        loop {
            match self.cleanup() {
                Err(e)
                    if e.kind() == ErrorKind::WouldBlock
                        && std::time::Instant::now() < deadline =>
                {
                    std::thread::sleep(super::process::POLL_INTERVAL);
                }
                result => return result,
            }
        }
    }

    pub fn cleanup(&mut self) -> io::Result<()> {
        self.finished = true;
        let slot = self.path.parent().ok_or_else(invalid)?;
        let root = slot.parent().ok_or_else(invalid)?;
        plain(root, true)?;
        if root.canonicalize()? != root
            || !same_lease(&self.lease_path, &self.lock)?
            || read_record(&self.lock)? != self.record
        {
            return Err(invalid());
        }
        plain(slot, true)?;
        let owner = slot.join(".owner");
        plain(&owner, false)?;
        let owner_file = File::open(&owner)?;
        #[cfg(unix)]
        owner_file.try_lock().map_err(io::Error::from)?;
        let marker = read_record(&owner_file)?;
        let expected = marker
            .strip_prefix(&format!("{}/", self.record))
            .filter(|id| is_id(id))
            .ok_or_else(invalid)?;
        // Keep ownership records until the payload is gone, so a locked
        // artifact can be retried after restart. Internal links are unlinked.
        match plain(&self.path, true) {
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            result => {
                result?;
                if identity(&self.path.metadata()?)? != expected {
                    return Err(invalid());
                }
                fs::remove_dir_all(&self.path)?;
            }
        }
        match fs::symlink_metadata(&self.path) {
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            _ => return Err(invalid()),
        }
        fs::remove_file(owner)?;
        fs::remove_dir(slot)?;
        fs::remove_file(&self.lease_path)
    }

    #[cfg(test)]
    pub(super) fn simulate_crash(mut self) {
        // Model the desktop having finished exiting. Concurrent test workers
        // may be between fork and exec and still have duplicate parent FDs.
        // This releases only that parent lock, never the child's activity lock.
        self.lock.unlock().unwrap();
        self.finished = true;
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if !self.finished {
            if let Err(e) = self.cleanup() {
                eprintln!("ISOLATED_TEST_CLEANUP_UNVERIFIED: {e}");
            }
        }
    }
}

pub(crate) fn recover(cache: &Path) {
    let Ok(entries) = store(cache, None).and_then(fs::read_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".lease"))
            .filter(|id| is_id(id))
        else {
            continue;
        };
        let lease_path = entry.path();
        if plain(&lease_path, false).is_err() {
            continue;
        }
        let Ok(lock) = OpenOptions::new().read(true).write(true).open(&lease_path) else {
            continue;
        };
        // A live run, even in a different MAIN process, still owns the lock.
        if lock.try_lock().is_err() {
            continue;
        }
        let Ok(record) = read_record(&lock) else {
            continue;
        };
        if !record
            .strip_prefix(&format!("MAIN/isolated/v1/{id}/"))
            .is_some_and(is_id)
        {
            continue;
        }
        let path = lease_path.with_file_name(id).join("payload");
        let mut scratch = Scratch {
            path,
            lease_path,
            lock,
            record,
            finished: false,
        };
        if let Err(e) = scratch.cleanup() {
            if e.kind() == ErrorKind::WouldBlock {
                continue;
            }
            eprintln!("ISOLATED_TEST_RECOVERY_UNVERIFIED: {e}");
        }
    }
}

//! The kernel's own file system code, for the SDK: reads a file of a disk,
//! writes files into one before it is started, and makes volumes, from a
//! few files or from a directory of an image. The host holds the disks'
//! bytes, and may suspend the module while it fetches them.
//!
//! Strings and results cross as a pointer and a length in one u64. The host
//! allocates what it passes with `alloc`; `take` frees what it was given.

use std::sync::{Arc, Mutex};

use jk_core::block::{BlockDevice, IoError, SECTOR, check_range};
use jk_core::burrow::format::{S_IFDIR, S_IFLNK, S_IFMT, S_IFREG};
use jk_core::burrow::{FormatOptions, Fs, FsError, SetAttr};

const ROOT: u32 = 2;
/// More than any file the SDK reads.
const FILE_MAX: u64 = 4 << 20;
const LINKS_MAX: usize = 40;
const PIECE: usize = 1 << 20;

/// The host's disks: what is read from and, for `seed`, what is made.
const SOURCE: i32 = 0;
const TARGET: i32 = 1;

#[link(wasm_import_module = "env")]
unsafe extern "C" {
    /// Copies `len` bytes of a disk at `offset` to `into`; 0 if it did.
    fn read(disk: i32, offset: f64, into: *mut u8, len: usize) -> i32;
    /// Writes `len` bytes of `from` to a disk at `offset`; 0 if it did.
    fn write(disk: i32, offset: f64, from: *const u8, len: usize) -> i32;
}

struct Disk {
    id: i32,
    sectors: u64,
    read_only: bool,
}

impl Disk {
    fn new(id: i32, size: f64, read_only: bool) -> Arc<Self> {
        let sectors = size as u64 / SECTOR as u64;
        Arc::new(Self {
            id,
            sectors,
            read_only,
        })
    }
}

impl BlockDevice for Disk {
    fn sectors(&self) -> u64 {
        self.sectors
    }
    fn read(&self, sector: u64, buf: &mut [u8]) -> Result<(), IoError> {
        check_range(self.sectors, sector, buf.len())?;
        // SAFETY: the host writes `buf.len()` bytes at `buf`, which is
        // borrowed for the call.
        match unsafe {
            read(
                self.id,
                (sector * SECTOR as u64) as f64,
                buf.as_mut_ptr(),
                buf.len(),
            )
        } {
            0 => Ok(()),
            _ => Err(IoError::Device),
        }
    }
    fn write(&self, sector: u64, buf: &[u8]) -> Result<(), IoError> {
        if self.read_only {
            return Err(IoError::ReadOnly);
        }
        check_range(self.sectors, sector, buf.len())?;
        // SAFETY: the host reads `buf.len()` bytes at `buf`, which is
        // borrowed for the call.
        match unsafe {
            write(
                self.id,
                (sector * SECTOR as u64) as f64,
                buf.as_ptr(),
                buf.len(),
            )
        } {
            0 => Ok(()),
            _ => Err(IoError::Device),
        }
    }
    fn flush(&self) -> Result<(), IoError> {
        // Who asked for the disk flushes it, once all of it is written.
        Ok(())
    }
    fn read_only(&self) -> bool {
        self.read_only
    }
}

struct Memory(Mutex<Vec<u8>>);

impl BlockDevice for Memory {
    fn sectors(&self) -> u64 {
        self.0.lock().map_or(0, |b| b.len() as u64 / SECTOR as u64)
    }
    fn read(&self, sector: u64, buf: &mut [u8]) -> Result<(), IoError> {
        check_range(self.sectors(), sector, buf.len())?;
        let at = sector as usize * SECTOR;
        let bytes = self.0.lock().map_err(|_| IoError::Device)?;
        buf.copy_from_slice(&bytes[at..at + buf.len()]);
        Ok(())
    }
    fn write(&self, sector: u64, buf: &[u8]) -> Result<(), IoError> {
        check_range(self.sectors(), sector, buf.len())?;
        let at = sector as usize * SECTOR;
        let mut bytes = self.0.lock().map_err(|_| IoError::Device)?;
        bytes[at..at + buf.len()].copy_from_slice(buf);
        Ok(())
    }
    fn flush(&self) -> Result<(), IoError> {
        Ok(())
    }
    fn read_only(&self) -> bool {
        false
    }
}

fn text(e: FsError) -> String {
    format!("{e:?}")
}

fn mount(disk: Arc<Disk>) -> Result<Fs, String> {
    if !Fs::probe(&*disk) {
        return Err("not a Burrow file system".into());
    }
    Fs::mount(disk).map_err(text)
}

/// What a path leads to.
enum At {
    Found(u32),
    /// Nothing yet, but this is its directory and its name there.
    Missing(u32, Vec<u8>),
    /// Not even its directory.
    Nowhere,
}

/// Follows `path` and the links on it. `make`: directories that are not
/// there are made, at that time.
fn walk(fs: &mut Fs, path: &[u8], make: Option<u64>) -> Result<At, FsError> {
    let split = |p: &[u8]| -> Vec<Vec<u8>> {
        p.split(|b| *b == b'/')
            .filter(|n| !n.is_empty() && *n != b".")
            .rev()
            .map(<[u8]>::to_vec)
            .collect()
    };
    let mut left = split(path);
    let mut trail = vec![ROOT];
    let mut links = 0;
    while let Some(name) = left.pop() {
        if name == b".." {
            if trail.len() > 1 {
                trail.pop();
            }
            continue;
        }
        let dir = *trail.last().unwrap_or(&ROOT);
        let Some((ino, ..)) = fs.lookup(dir, &name)? else {
            match make {
                _ if left.is_empty() => return Ok(At::Missing(dir, name)),
                Some(now) => trail.push(directory(fs, dir, &name, now)?),
                None => return Ok(At::Nowhere),
            }
            continue;
        };
        let inode = fs.getattr(ino)?;
        if inode.mode & S_IFMT == S_IFLNK {
            links += 1;
            if links > LINKS_MAX {
                return Err(FsError::TooManyLinks);
            }
            let target = fs.readlink(ino)?;
            if target.first() == Some(&b'/') {
                trail.truncate(1);
            }
            left.extend(split(&target));
        } else {
            trail.push(ino);
        }
    }
    Ok(At::Found(*trail.last().unwrap_or(&ROOT)))
}

/// A new directory, of its parent's owner.
fn directory(fs: &mut Fs, dir: u32, name: &[u8], now: u64) -> Result<u32, FsError> {
    let owner = fs.getattr(dir)?;
    fs.create(dir, name, S_IFDIR | 0o755, owner.uid, owner.gid, 0, now)
}

/// The bytes at `path`, following links; `None` if there is no such file.
fn cat(size: f64, path: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let mut fs = mount(Disk::new(SOURCE, size, true))?;
    let ino = match walk(&mut fs, path, None) {
        Ok(At::Found(ino)) => ino,
        Ok(_) | Err(FsError::NotDir) => return Ok(None),
        Err(e) => return Err(text(e)),
    };
    let inode = fs.getattr(ino).map_err(text)?;
    if inode.mode & S_IFMT != S_IFREG {
        return Err("not a file".into());
    }
    if inode.size > FILE_MAX {
        return Err("larger than what this reads".into());
    }
    let mut out = vec![0; inode.size as usize];
    let mut at = 0;
    while at < out.len() {
        match fs.read(ino, at as u64, &mut out[at..]).map_err(text)? {
            0 => break,
            n => at += n,
        }
    }
    Ok(Some(out))
}

/// A list from the host: each item is a u32 length and that many bytes.
struct Items<'a>(&'a [u8]);

impl<'a> Items<'a> {
    fn next(&mut self) -> Result<Option<&'a [u8]>, String> {
        let Some((head, rest)) = self.0.split_first_chunk::<4>() else {
            return Ok(None);
        };
        let (item, rest) = rest
            .split_at_checked(u32::from_le_bytes(*head) as usize)
            .ok_or("short list")?;
        self.0 = rest;
        Ok(Some(item))
    }
}

/// Writes `files` into a disk, as the image could have had them: a list of
/// a path, its kind (`d` a directory, `x` a file that can be run, `f` any
/// other) and its bytes. A file that is there keeps its owner and mode.
fn put(size: f64, files: &[u8], now: u64) -> Result<Option<Vec<u8>>, String> {
    let mut fs = mount(Disk::new(SOURCE, size, false))?;
    let mut items = Items(files);
    while let Some(path) = items.next()? {
        let kind = items.next()?.ok_or("a path without its kind")?;
        let data = items.next()?.ok_or("a path without its bytes")?;
        put_one(&mut fs, path, kind, data, now)
            .map_err(|e| format!("{}: {e:?}", String::from_utf8_lossy(path)))?;
    }
    fs.unmount().map_err(text)?;
    Ok(None)
}

fn put_one(fs: &mut Fs, path: &[u8], kind: &[u8], data: &[u8], now: u64) -> Result<(), FsError> {
    let at = walk(fs, path, Some(now))?;
    if kind == b"d" {
        return match at {
            At::Found(ino) if fs.getattr(ino)?.is_dir() => Ok(()),
            At::Found(_) => Err(FsError::NotDir),
            At::Missing(dir, name) => directory(fs, dir, &name, now).map(|_| ()),
            At::Nowhere => Err(FsError::NotFound),
        };
    }
    let ino = match at {
        At::Found(ino) => {
            if fs.getattr(ino)?.is_dir() {
                return Err(FsError::IsDir);
            }
            fs.truncate(ino, 0, now)?;
            ino
        }
        At::Missing(dir, name) => {
            let owner = fs.getattr(dir)?;
            let mode = if kind == b"x" { 0o755 } else { 0o644 };
            fs.create(dir, &name, S_IFREG | mode, owner.uid, owner.gid, 0, now)?
        }
        At::Nowhere => return Err(FsError::NotFound),
    };
    for (i, piece) in data.chunks(PIECE).enumerate() {
        fs.write(ino, (i * PIECE) as u64, piece, now)?;
    }
    Ok(())
}

/// Makes a volume on the host's second disk that holds what the directory
/// `path` of the first one does, or nothing if there is none.
fn seed(
    size: f64,
    path: &[u8],
    volume: f64,
    uuid: [u8; 16],
    now: u64,
) -> Result<Option<Vec<u8>>, String> {
    let mut from = mount(Disk::new(SOURCE, size, true))?;
    let source = match walk(&mut from, path, None) {
        Ok(At::Found(ino)) => Some((ino, from.getattr(ino).map_err(text)?)),
        Ok(_) => None,
        Err(e) => return Err(text(e)),
    };
    let mut options = FormatOptions {
        uuid,
        now_ns: now,
        ..FormatOptions::default()
    };
    if let Some((_, inode)) = &source {
        if !inode.is_dir() {
            return Err("NotDir".into());
        }
        options.root_mode = inode.mode & 0o7777;
        options.root_uid = inode.uid;
        options.root_gid = inode.gid;
    }
    let disk = Disk::new(TARGET, volume, false);
    Fs::format(&*disk, &options).map_err(text)?;
    let mut to = Fs::mount(disk).map_err(text)?;
    if let Some((ino, _)) = source {
        copy(&mut from, ino, &mut to, ROOT, now).map_err(text)?;
    }
    to.unmount().map_err(text)?;
    Ok(None)
}

/// Copies what is in directory `source` into `target`, and below.
fn copy(from: &mut Fs, source: u32, to: &mut Fs, target: u32, now: u64) -> Result<(), FsError> {
    let mut todo = vec![(source, target)];
    let mut times = Vec::new();
    let mut buffer = vec![0; PIECE];
    while let Some((source, target)) = todo.pop() {
        let mut cookie = 0;
        loop {
            let entries = from.readdir(source, cookie, 256)?;
            let Some(last) = entries.last() else { break };
            cookie = last.next;
            for entry in entries {
                if entry.name == b"." || entry.name == b".." {
                    continue;
                }
                let inode = from.getattr(entry.ino)?;
                let (uid, gid) = (inode.uid, inode.gid);
                let ino = match inode.mode & S_IFMT {
                    S_IFLNK => {
                        let link = from.readlink(entry.ino)?;
                        to.symlink(target, &entry.name, &link, uid, gid, now)?
                    }
                    _ => to.create(target, &entry.name, inode.mode, uid, gid, inode.rdev, now)?,
                };
                match inode.mode & S_IFMT {
                    S_IFDIR => todo.push((entry.ino, ino)),
                    S_IFREG => {
                        let mut at = 0;
                        while at < inode.size {
                            let n = from.read(entry.ino, at, &mut buffer)?;
                            if n == 0 {
                                break;
                            }
                            to.write(ino, at, &buffer[..n], now)?;
                            at += n as u64;
                        }
                    }
                    _ => {}
                }
                times.push((ino, inode.mtime));
            }
        }
    }
    // Last: making a directory's files changes its time.
    for (ino, mtime) in times {
        let attr = SetAttr {
            mtime: Some(mtime),
            ..SetAttr::default()
        };
        to.setattr(ino, &attr, now)?;
    }
    Ok(())
}

/// A volume with `files`: a u32 length and the bytes of each path and each
/// content in turn.
fn mkfs(files: &[u8], uuid: [u8; 16], now_ns: u64) -> Result<Vec<u8>, String> {
    let size = (files.len() * 2 + (5 << 20)).next_multiple_of(1 << 20);
    let disk = Arc::new(Memory(Mutex::new(vec![0; size])));
    let options = FormatOptions {
        uuid,
        now_ns,
        ..FormatOptions::default()
    };
    Fs::format(&*disk, &options).map_err(text)?;
    let mut fs = Fs::mount(disk.clone()).map_err(text)?;
    let mut items = Items(files);
    while let Some(path) = items.next()? {
        let data = items.next()?.ok_or("a path without its contents")?;
        let mut names: Vec<&[u8]> = path
            .split(|b| *b == b'/')
            .filter(|n| !n.is_empty())
            .collect();
        let name = names.pop().ok_or("an empty path")?;
        let mut dir = ROOT;
        for part in names {
            dir = match fs.lookup(dir, part).map_err(text)? {
                Some((ino, ..)) => ino,
                None => fs
                    .create(dir, part, S_IFDIR | 0o755, 0, 0, 0, now_ns)
                    .map_err(text)?,
            };
        }
        let ino = fs
            .create(dir, name, S_IFREG | 0o644, 0, 0, 0, now_ns)
            .map_err(text)?;
        fs.write(ino, 0, data, now_ns).map_err(text)?;
    }
    fs.unmount().map_err(text)?;
    let bytes = disk.0.lock().map_err(|_| "the disk")?.clone();
    Ok(bytes)
}

fn give(mut bytes: Vec<u8>) -> u64 {
    bytes.shrink_to_fit();
    let packed = (bytes.as_ptr() as u64) << 32 | bytes.len() as u64;
    std::mem::forget(bytes);
    packed
}

/// The first byte says what follows: 0 the bytes, 1 nothing, 2 an error.
fn answer(result: Result<Option<Vec<u8>>, String>) -> u64 {
    give(match result {
        Ok(Some(bytes)) => [&[0], &bytes[..]].concat(),
        Ok(None) => vec![1],
        Err(e) => [&[2], e.as_bytes()].concat(),
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}

/// # Safety
/// `ptr` and `len` are one allocation of `alloc` or of an answer, not used
/// again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn take(ptr: *mut u8, len: usize) {
    // SAFETY: by the contract above.
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
}

/// # Safety
/// `path` and `len` are bytes the host wrote.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn file(size: f64, path: *const u8, len: usize) -> u64 {
    // SAFETY: by the contract above.
    answer(cat(size, unsafe { std::slice::from_raw_parts(path, len) }))
}

/// # Safety
/// `files` and `len` are a list the host wrote.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn write_files(size: f64, files: *const u8, len: usize, now_ms: f64) -> u64 {
    // SAFETY: by the contract above.
    let files = unsafe { std::slice::from_raw_parts(files, len) };
    answer(put(size, files, (now_ms * 1e6) as u64))
}

/// # Safety
/// `path` and `len` are bytes the host wrote, after 16 bytes of UUID.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn seed_volume(
    size: f64,
    path: *const u8,
    len: usize,
    volume: f64,
    now_ms: f64,
) -> u64 {
    // SAFETY: by the contract above.
    let input = unsafe { std::slice::from_raw_parts(path, len) };
    answer(match input.split_first_chunk::<16>() {
        Some((uuid, path)) => seed(size, path, volume, *uuid, (now_ms * 1e6) as u64),
        None => Err("no UUID".into()),
    })
}

/// # Safety
/// `files` and `len` are a list the host wrote, after 16 bytes of UUID.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn volume(files: *const u8, len: usize, now_ms: f64) -> u64 {
    // SAFETY: by the contract above.
    let input = unsafe { std::slice::from_raw_parts(files, len) };
    answer(match input.split_first_chunk::<16>() {
        Some((uuid, files)) => mkfs(files, *uuid, (now_ms * 1e6) as u64).map(Some),
        None => Err("no UUID".into()),
    })
}

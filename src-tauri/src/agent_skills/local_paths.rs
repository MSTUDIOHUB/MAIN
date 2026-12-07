use super::{admit_skill_resources, read_skill_entry, DiscoveredPersonalAgentSkill};
use serde::{Deserialize, Serialize};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};

const LINKS_FILE: &str = "registered-skill-paths.json";
const MAX_LINKS: usize = 256;
const MAX_PATH_BYTES: usize = 4_096;
const MAX_REGISTRY_BYTES: u64 = 4 * 1024 * 1024;
static LINKS_WRITE: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillPathScope {
    Personal,
    Workspace,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalSkillLink {
    entry_path: PathBuf,
    workspace: Option<PathBuf>,
}

impl LocalSkillLink {
    fn apply(&self, entry: &mut DiscoveredPersonalAgentSkill) {
        entry.registered_path = true;
        if self.workspace.is_some() {
            entry.scope = "workspace".into();
        }
    }

    fn metadata(&self) -> DiscoveredPersonalAgentSkill {
        let mut entry = DiscoveredPersonalAgentSkill {
            entry_path: self.entry_path.to_string_lossy().into_owned(),
            base_path: self
                .entry_path
                .parent()
                .unwrap_or(&self.entry_path)
                .to_string_lossy()
                .into_owned(),
            platform_source: "custom".into(),
            scope: "personal".into(),
            content: String::new(),
            openai_yaml: None,
            supporting_files: Vec::new(),
            registered_path: true,
            path_unavailable: false,
        };
        self.apply(&mut entry);
        entry
    }
}

fn absolute_path(raw: &str) -> Result<&Path, String> {
    let path = Path::new(raw);
    if raw.len() > MAX_PATH_BYTES
        || !path.is_absolute()
        || raw.chars().any(char::is_control)
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("SKILL_PATH_INVALID: expected an absolute path".into());
    }
    Ok(path)
}

fn canonical_workspace(workspace: Option<&str>) -> Option<PathBuf> {
    let path = absolute_path(workspace?).ok()?;
    crate::trusted_execution::canonical_workspace_root(path).ok()
}

fn is_skill_entry(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"))
        && !path.components().any(|part| {
            part.as_os_str()
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(".system"))
        })
}

fn read_links(app_data_dir: &Path) -> Result<Vec<LocalSkillLink>, String> {
    let path = app_data_dir.join(LINKS_FILE);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    if !metadata.is_file() || metadata.len() > MAX_REGISTRY_BYTES {
        return Err("SKILL_PATH_REGISTRY_INVALID: expected a bounded regular file".into());
    }
    let mut content = Vec::new();
    fs::File::open(path)
        .map_err(|error| error.to_string())?
        .take(MAX_REGISTRY_BYTES + 1)
        .read_to_end(&mut content)
        .map_err(|error| error.to_string())?;
    if content.len() as u64 > MAX_REGISTRY_BYTES {
        return Err("SKILL_PATH_REGISTRY_INVALID: registry exceeds its size limit".into());
    }
    let links: Vec<LocalSkillLink> =
        serde_json::from_slice(&content).map_err(|error| error.to_string())?;
    if links.len() > MAX_LINKS
        || links.iter().any(|link| {
            absolute_path(&link.entry_path.to_string_lossy()).is_err()
                || !is_skill_entry(&link.entry_path)
                || link
                    .workspace
                    .as_ref()
                    .is_some_and(|path| absolute_path(&path.to_string_lossy()).is_err())
        })
    {
        return Err("SKILL_PATH_REGISTRY_INVALID: invalid registration".into());
    }
    Ok(links)
}

fn write_links(app_data_dir: &Path, links: &[LocalSkillLink]) -> Result<(), String> {
    fs::create_dir_all(app_data_dir).map_err(|error| error.to_string())?;
    let mut temp =
        tempfile::NamedTempFile::new_in(app_data_dir).map_err(|error| error.to_string())?;
    serde_json::to_writer(&mut temp, links).map_err(|error| error.to_string())?;
    temp.flush()
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    temp.persist(app_data_dir.join(LINKS_FILE))
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn register_local_agent_skill_in_app_data(
    app_data_dir: &Path,
    raw_path: &str,
    workspace: Option<&str>,
    scope: Option<SkillPathScope>,
) -> Result<DiscoveredPersonalAgentSkill, String> {
    let path = absolute_path(raw_path)?;
    let workspace = canonical_workspace(workspace);
    if scope == Some(SkillPathScope::Workspace) && workspace.is_none() {
        return Err("SKILL_PATH_WORKSPACE_REQUIRED: open a workspace first".into());
    }
    let path = if path.is_dir() {
        path.join("SKILL.md")
    } else {
        path.to_path_buf()
    };
    if !is_skill_entry(&path) {
        return Err("SKILL_PATH_INVALID: select a SKILL.md file or its folder".into());
    }
    let mut entry =
        read_skill_entry(&path).map_err(|error| format!("SKILL_PATH_UNREADABLE: {error}"))?;
    let entry_path = absolute_path(&entry.entry_path)?.to_path_buf();
    if !is_skill_entry(&entry_path) {
        return Err("SKILL_PATH_INVALID: select a Skill outside internal system folders".into());
    }
    let within_workspace = workspace
        .as_ref()
        .is_some_and(|root| entry_path.starts_with(root));
    if scope == Some(SkillPathScope::Personal) && within_workspace {
        return Err(
            "SKILL_PATH_PROJECT_ONLY: choose the current workspace for a project file".into(),
        );
    }
    let workspace =
        workspace.filter(|_| scope == Some(SkillPathScope::Workspace) || within_workspace);
    let link = LocalSkillLink {
        entry_path,
        workspace,
    };
    link.apply(&mut entry);
    let _guard = LINKS_WRITE
        .lock()
        .map_err(|_| "Skill path registry unavailable")?;
    let mut links = read_links(app_data_dir)?;
    if !links.contains(&link) {
        if links.len() >= MAX_LINKS {
            return Err("SKILL_PATH_REGISTRY_FULL: too many registered paths".into());
        }
        links.push(link);
        write_links(app_data_dir, &links)?;
    }
    admit_skill_resources(std::slice::from_ref(&entry))?;
    Ok(entry)
}

pub fn unregister_local_agent_skill_in_app_data(
    app_data_dir: &Path,
    entry_path: &str,
    workspace: Option<&str>,
    scope: Option<SkillPathScope>,
) -> Result<(), String> {
    let entry_path = absolute_path(entry_path)?;
    if !is_skill_entry(entry_path) {
        return Err("SKILL_PATH_INVALID: expected the linked SKILL.md file".into());
    }
    let _guard = LINKS_WRITE
        .lock()
        .map_err(|_| "Skill path registry unavailable")?;
    let mut links = read_links(app_data_dir)?;
    let workspace = match scope {
        Some(SkillPathScope::Personal) => None,
        Some(SkillPathScope::Workspace) => Some(
            canonical_workspace(workspace)
                .ok_or("SKILL_PATH_WORKSPACE_REQUIRED: open a workspace first")?,
        ),
        None => canonical_workspace(workspace).filter(|workspace| {
            links.iter().any(|link| {
                link.entry_path == entry_path && link.workspace.as_ref() == Some(workspace)
            })
        }),
    };
    let previous_size = links.len();
    links.retain(|link| link.entry_path != entry_path || link.workspace != workspace);
    if links.len() != previous_size {
        write_links(app_data_dir, &links)?;
    }
    Ok(())
}

pub(super) fn merge_registered_links(
    app_data_dir: &Path,
    workspace: Option<&Path>,
    entries: &mut Vec<DiscoveredPersonalAgentSkill>,
) -> Result<(), String> {
    let links = visible_links(app_data_dir, workspace)?;
    let indexes = entries
        .iter()
        .enumerate()
        .map(|(index, entry)| (entry.entry_path.clone(), index))
        .collect::<HashMap<_, _>>();
    for link in links {
        let mut entry = match read_skill_entry(&link.entry_path) {
            Ok(entry) if Path::new(&entry.entry_path) == link.entry_path => entry,
            _ => DiscoveredPersonalAgentSkill {
                path_unavailable: true,
                ..link.metadata()
            },
        };
        if let Some(&index) = indexes.get(&entry.entry_path) {
            let existing = &mut entries[index];
            if !entry.path_unavailable
                && (existing.scope == "workspace") == link.workspace.is_some()
            {
                // Built-in discovery already found this path at the same
                // scope. Keep its native source classification.
                link.apply(existing);
            } else {
                link.apply(&mut entry);
                *existing = entry;
            }
        } else {
            link.apply(&mut entry);
            entries.push(entry);
        }
    }
    Ok(())
}

fn visible_links(
    app_data_dir: &Path,
    workspace: Option<&Path>,
) -> Result<Vec<LocalSkillLink>, String> {
    let workspace = workspace
        .filter(|path| path.is_absolute())
        .and_then(|path| crate::trusted_execution::canonical_workspace_root(path).ok());
    let mut links = read_links(app_data_dir)?;
    links.retain(|link| link.workspace.is_none() || link.workspace == workspace);
    // Show the project registration if both scopes link the same file.
    links.sort_by_key(|link| Reverse(link.workspace.is_some()));
    let mut seen = HashSet::new();
    links.retain(|link| seen.insert(link.entry_path.clone()));
    Ok(links)
}

pub fn list_registered_local_agent_skill_paths_in_app_data(
    app_data_dir: &Path,
    workspace: Option<&str>,
) -> Result<Vec<DiscoveredPersonalAgentSkill>, String> {
    Ok(visible_links(app_data_dir, workspace.map(Path::new))?
        .iter()
        .map(LocalSkillLink::metadata)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_skills::{
        discover_personal_agent_skills_in_app_data, read_agent_skill_resource,
    };

    fn fixture(path: &Path) -> PathBuf {
        fs::create_dir_all(path.join("references")).unwrap();
        fs::write(path.join("SKILL.md"), "# Local guidance").unwrap();
        fs::write(
            path.join("references/example.md"),
            "exact supporting guidance",
        )
        .unwrap();
        path.join("SKILL.md").canonicalize().unwrap()
    }

    fn discover(
        app_data: &Path,
        workspace: Option<&Path>,
        sources: Vec<String>,
    ) -> Vec<DiscoveredPersonalAgentSkill> {
        discover_personal_agent_skills_in_app_data(
            app_data,
            workspace.map(|path| path.to_string_lossy().into_owned()),
            Some(sources),
        )
        .unwrap()
    }

    #[test]
    fn local_skill_links_stay_at_the_source_and_respect_source_disable_and_exact_workspace() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("main-app-data");
        let a = root.path().join("project-a");
        let b = root.path().join("project-b");
        let folder = root.path().join("external folder");
        let entry = fixture(&folder);
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        let a_str = a.to_str();
        let entry_str = entry.to_str().unwrap();
        let register = |path: &str| {
            register_local_agent_skill_in_app_data(
                &app_data,
                path,
                a_str,
                Some(SkillPathScope::Workspace),
            )
            .unwrap()
        };
        let document = register(folder.to_str().unwrap());
        assert_eq!(document.entry_path, entry_str);
        assert_eq!(document.scope, "workspace");
        assert!(document.registered_path);
        assert_eq!(register(entry_str).entry_path, document.entry_path);
        assert_eq!(read_links(&app_data).unwrap().len(), 1);
        assert!(discover(&app_data, Some(&b), vec!["custom".into()]).is_empty());
        assert!(discover(&app_data, Some(&a), Vec::new()).is_empty());
        assert!(discover(&app_data, None, vec!["custom".into()]).is_empty());

        // The registry stores an identity, so later discovery sees the live file.
        fs::write(&entry, "# Updated guidance").unwrap();
        let documents = discover(&app_data, Some(&a), vec!["custom".into()]);
        assert_eq!(documents.len(), 1);
        assert_eq!(documents[0].content, "# Updated guidance");
        assert_eq!(
            read_agent_skill_resource(entry_str.into(), "references/example.md".into()).unwrap(),
            "exact supporting guidance",
        );
        let registry = fs::read_to_string(app_data.join(LINKS_FILE)).unwrap();
        assert!(!registry.contains("guidance"));

        unregister_local_agent_skill_in_app_data(
            &app_data,
            entry_str,
            a_str,
            Some(SkillPathScope::Workspace),
        )
        .unwrap();
        assert!(discover(&app_data, Some(&a), vec!["custom".into()]).is_empty());
        assert!(entry.is_file());
    }

    #[test]
    fn project_files_keep_project_scope_and_stale_links_can_be_removed() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("main-app-data");
        let workspace = root.path().join("workspace");
        let dir = workspace.join("skill");
        let entry = fixture(&dir);
        let promoted = register_local_agent_skill_in_app_data(
            &app_data,
            dir.to_str().unwrap(),
            workspace.to_str(),
            Some(SkillPathScope::Personal),
        );
        assert!(matches!(promoted, Err(error) if error.starts_with("SKILL_PATH_PROJECT_ONLY")));
        let document = register_local_agent_skill_in_app_data(
            &app_data,
            dir.to_str().unwrap(),
            workspace.to_str(),
            None,
        )
        .unwrap();
        assert_eq!(document.scope, "workspace");
        assert!(discover(&app_data, None, vec!["custom".into()]).is_empty());
        fs::remove_file(&entry).unwrap();
        let documents = discover(&app_data, Some(&workspace), vec!["custom".into()]);
        assert_eq!(documents.len(), 1);
        assert!(documents[0].path_unavailable);
        assert!(documents[0].content.is_empty());
        unregister_local_agent_skill_in_app_data(
            &app_data,
            entry.to_str().unwrap(),
            workspace.to_str(),
            Some(SkillPathScope::Workspace),
        )
        .unwrap();
        assert!(discover(&app_data, Some(&workspace), vec!["custom".into()]).is_empty());
    }

    #[test]
    fn path_management_metadata_uses_the_workspace_link_then_reveals_the_global_link() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("main-app-data");
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let entry = fixture(&root.path().join("external"));
        let path = entry.to_str().unwrap();
        let scope = workspace.to_str();
        register_local_agent_skill_in_app_data(
            &app_data,
            path,
            scope,
            Some(SkillPathScope::Personal),
        )
        .unwrap();
        register_local_agent_skill_in_app_data(
            &app_data,
            path,
            scope,
            Some(SkillPathScope::Workspace),
        )
        .unwrap();
        let current =
            list_registered_local_agent_skill_paths_in_app_data(&app_data, scope).unwrap();
        assert_eq!(current.len(), 1);
        assert_eq!(current[0].scope, "workspace");
        assert!(current[0].registered_path);
        assert!(current[0].content.is_empty());
        assert!(current[0].supporting_files.is_empty());
        unregister_local_agent_skill_in_app_data(
            &app_data,
            path,
            scope,
            Some(SkillPathScope::Workspace),
        )
        .unwrap();
        let remaining =
            list_registered_local_agent_skill_paths_in_app_data(&app_data, scope).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].scope, "personal");
    }

    #[test]
    fn only_absolute_valid_skill_markdown_can_be_registered() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("main-app-data");
        let dir = root.path().join("skill");
        let entry = fixture(&dir);
        let other_file = dir.join("notes.md");
        fs::write(&other_file, "# unrelated").unwrap();
        let try_register =
            |path: &str| register_local_agent_skill_in_app_data(&app_data, path, None, None);
        assert!(try_register("skill/SKILL.md").is_err());
        assert!(try_register(other_file.to_str().unwrap()).is_err());
        assert!(register_local_agent_skill_in_app_data(
            &app_data,
            entry.to_str().unwrap(),
            None,
            Some(SkillPathScope::Workspace),
        )
        .is_err());
        fs::write(&entry, b"\0").unwrap();
        assert!(try_register(entry.to_str().unwrap()).is_err());
        fs::write(&entry, " \n").unwrap();
        assert!(try_register(entry.to_str().unwrap()).is_err());
        assert!(read_links(&app_data).unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_retargeted_link_cannot_change_the_registered_entry_identity() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("main-app-data");
        let folder = root.path().join("registered");
        let entry = fixture(&folder);
        let alternate = fixture(&root.path().join("alternate"));
        register_local_agent_skill_in_app_data(&app_data, entry.to_str().unwrap(), None, None)
            .unwrap();
        fs::remove_file(&entry).unwrap();
        std::os::unix::fs::symlink(&alternate, &entry).unwrap();
        assert!(register_local_agent_skill_in_app_data(
            &app_data,
            entry.to_str().unwrap(),
            None,
            None,
        )
        .is_err());
        let documents = discover(&app_data, None, vec!["custom".into()]);
        assert_eq!(documents.len(), 1);
        assert!(documents[0].path_unavailable);
        assert!(
            read_agent_skill_resource(entry.to_string_lossy().into_owned(), "SKILL.md".into())
                .is_err()
        );
    }
}

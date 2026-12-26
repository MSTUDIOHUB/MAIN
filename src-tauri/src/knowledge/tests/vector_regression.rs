use super::super::vector_index::{has_vectors, profile, Job};
use super::*;
fn configure(root: &Path, url: &str, model: &str) -> embeddings::KnowledgeEmbeddingConfig {
    embeddings::save_embedding_config(root, true, url.into(), model.into(), None, false).unwrap();
    embeddings::load_embedding_config(root)
}

#[test]
fn space_switch_rebuilds_even_when_dimensions_match_and_resumes_after_interruption() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let kb = create_knowledge_base(root, "space", "").unwrap().id;
    for i in 0..=embeddings::EMBEDDING_BATCH_SIZE {
        add_source(
            root,
            &kb,
            &format!("file{i}.md"),
            &format!("word{i} contents"),
        );
    }
    let refs = [base_ref(root, &kb)];
    let previous = configure(root, "http://localhost/v1", "one");
    let before = profile(&previous).unwrap();
    let mut job = Job::start(root, &kb, &previous, false).unwrap();
    assert_eq!(job.total, embeddings::EMBEDDING_BATCH_SIZE + 1);
    while job.completed < job.total {
        let batch = job.next_batch().unwrap();
        assert!(batch.len() <= embeddings::EMBEDDING_BATCH_SIZE);
        job.publish(&batch, &vec![vec![1.0, 0.0]; batch.len()])
            .unwrap();
    }
    drop(job);
    assert_eq!(Job::start(root, &kb, &previous, false).unwrap().total, 0);
    assert!(has_vectors(root, &refs, &before).unwrap());
    let model = configure(root, "http://localhost/v1", "two");
    assert!(!has_vectors(root, &refs, &profile(&model).unwrap()).unwrap());
    let current = configure(root, "http://localhost/other", "one");
    let now = profile(&current).unwrap();
    assert!(!has_vectors(root, &refs, &now).unwrap());
    let mut job = Job::start(root, &kb, &current, false).unwrap();
    let batch = job.next_batch().unwrap();
    job.publish(&batch, &vec![vec![0.0, 1.0]; batch.len()])
        .unwrap();
    drop(job);
    assert!(!has_vectors(root, &refs, &before).unwrap());
    assert!(has_vectors(root, &refs, &now).unwrap());
    let wrong = search_hybrid(root, "unrelated", &refs, 5, Some((&before, &[0.0, 1.0]))).unwrap();
    assert!(wrong.hits.is_empty());
    let mut resume = Job::start(root, &kb, &current, false).unwrap();
    assert_eq!(resume.total, 1);
    let rest = resume.next_batch().unwrap();
    assert!(resume.publish(&rest, &[vec![1.0]]).is_err());
    resume.publish(&rest, &[vec![1.0, 0.0]]).unwrap();
    assert!(resume.next_batch().unwrap().is_empty());
}

#[test]
fn stale_inputs_cancel_or_config_changes_do_not_partially_commit() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let kb = create_knowledge_base(root, "stale", "").unwrap().id;
    let first = add_source(root, &kb, "first.md", "first contents");
    add_source(root, &kb, "second.md", "different");
    let cfg = configure(root, "http://localhost/v1", "embedding");
    let mut job = Job::start(root, &kb, &cfg, false).unwrap();
    assert!(Job::start(root, &kb, &cfg, true).is_err());
    let batch = job.next_batch().unwrap();
    let vectors = vec![vec![1.0]; 2];
    let conn = open_db(root, &kb).unwrap();
    conn.execute(
        "UPDATE chunks SET heading='changed' WHERE id=(SELECT MAX(id) FROM chunks)",
        [],
    )
    .unwrap();
    assert!(job.publish(&batch, &vectors).is_err());
    let count = || {
        conn.query_row(
            "SELECT COUNT(*) FROM chunks WHERE embedding_status='ready'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
    };
    assert_eq!(count(), 0);
    let new_batch = job.next_batch().unwrap();
    vector_index::cancel(&kb);
    assert!(job.publish(&new_batch, &vectors).is_err());
    assert_eq!(count(), 0);
    drop(job);
    let mut stale = Job::start(root, &kb, &cfg, false).unwrap();
    let new_batch = stale.next_batch().unwrap();
    let next = configure(root, "http://localhost/v1", "changed");
    assert!(stale.publish(&new_batch, &vectors).is_err());
    assert_eq!(count(), 0);
    drop(stale);
    let mut job = Job::start(root, &kb, &next, false).unwrap();
    let batch = job.next_batch().unwrap();
    job.publish(&batch, &vectors).unwrap();
    let preview = || inspect_source(root, &kb, &first.source.id, 0, 10).unwrap();
    assert_eq!(preview().embedded_chunks, 1);
    configure(root, "http://localhost/v1", "changed-again");
    assert_eq!(preview().embedded_chunks, 0);
    assert_eq!(preview().chunks[0].embedding_status, "not_required");
}

#[test]
fn lexical_recall_in_a_later_base_is_not_cut_off_by_an_earlier_base_or_a_stop_list() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut refs = Vec::new();
    for name in ["a", "b"] {
        let base = create_knowledge_base(root, name, "").unwrap();
        add_source(root, &base.id, "token.md", "when and where");
        refs.push(base_ref(root, &base.id));
    }
    let hits = search(root, "when missing", &refs, 5).unwrap().hits;
    assert_eq!(hits.len(), 2);
}

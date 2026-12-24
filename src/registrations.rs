//! New accounts per month, counted while an edition's update is prepared.
//!
//! The count reads the history that the update has just converted. It feeds one
//! page, so a failure keeps the previous report and never holds back an
//! edition's main figures.

use crate::article_themes::ThemeRequest;
use crate::atomic_json;
use anyhow::Result;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

pub(crate) const REPORT_FILE: &str = "account_creations.json";
const STAGE: &str = "account_creations";

/// Where an edition's report is, below the output directory. Editions last
/// updated before the count joined the pipeline keep it in the staging folder.
pub(crate) fn report_path(output_dir: &Path, wiki: &str) -> Result<Option<PathBuf>> {
    let own = format!("{wiki}/{REPORT_FILE}");
    for relative in [own, format!("_staging/account-creations/{wiki}.json")] {
        if output_dir.join(&relative).try_exists()? {
            return Ok(Some(relative.into()));
        }
    }
    Ok(None)
}

/// Add a registration report to a candidate, so that both are published together.
pub(crate) fn prepare(request: ThemeRequest<'_>) {
    prepare_with(request, |target| {
        let ThemeRequest { wiki, snapshot, .. } = request;
        crate::patrol::build_account_creation_staging_report(
            wiki,
            snapshot,
            request.data_dir,
            target,
        )
    });
}

fn prepare_with(request: ThemeRequest<'_>, count: impl Fn(&Path) -> Result<()>) {
    let ThemeRequest { wiki, snapshot, .. } = request;
    let target = request.candidate_dir.join(wiki).join(REPORT_FILE);
    let counted = crate::orchestration::timed_stage(STAGE, Some(wiki), || {
        count(&target).or_else(|error| {
            warn!(wiki, snapshot, "counting new accounts again: {error:#}");
            count(&target)
        })
    });
    let Err(error) = counted else {
        return;
    };
    warn!(wiki, snapshot, "new accounts were not counted: {error:#}");
    let kept = keep_previous(request.output_dir, wiki, &target);
    info!(wiki, kept = ?kept, "kept the previous new-account report");
}

fn keep_previous(output_dir: &Path, wiki: &str, target: &Path) -> Result<bool> {
    let Some(previous) = report_path(output_dir, wiki)? else {
        return Ok(false);
    };
    let report: Value = serde_json::from_slice(&fs::read(output_dir.join(previous))?)?;
    atomic_json::write(target, &report)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;
    use anyhow::bail;
    use serde_json::json;
    use std::cell::Cell;

    fn read(path: &Path) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }

    #[test]
    fn a_failed_count_is_repeated_once_and_then_keeps_the_newest_previous_report() -> Result<()> {
        let root = TestDir::new()?;
        let (output, candidate) = (root.path().join("output"), root.path().join("candidate"));
        let request = ThemeRequest {
            wiki: "tinywiki",
            snapshot: "2024-02",
            data_dir: root.path(),
            output_dir: &output,
            candidate_dir: &candidate,
        };
        let target = candidate.join("tinywiki").join(REPORT_FILE);
        let calls = Cell::new(0);
        let fail_until = |success: u32| {
            calls.set(0);
            prepare_with(request, |path| {
                calls.set(calls.get() + 1);
                if calls.get() < success {
                    bail!("source is unavailable");
                }
                atomic_json::write(path, &json!({"snapshot": "2024-02"}))
            });
            calls.get()
        };

        assert_eq!(fail_until(9), 2);
        assert!(!target.exists(), "there is no earlier report to keep");

        let staged = json!({"snapshot": "2023-12"});
        atomic_json::write(
            &output.join("_staging/account-creations/tinywiki.json"),
            &staged,
        )?;
        fail_until(9);
        assert_eq!(read(&target)?, staged);

        let published = json!({"snapshot": "2024-01"});
        atomic_json::write(&output.join("tinywiki").join(REPORT_FILE), &published)?;
        fail_until(9);
        assert_eq!(read(&target)?, published);

        assert_eq!(fail_until(2), 2);
        assert_eq!(read(&target)?, json!({"snapshot": "2024-02"}));
        assert_eq!(fail_until(1), 1);
        Ok(())
    }
}

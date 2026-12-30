//! Follows accounts over the years, between activity levels and between editions.
//!
//! First, every edition's history is reduced to one private file: how much each
//! account edited in each month. Then all these files are read together, account
//! by account. Only counts leave this module, and a count that could point to
//! fewer than 25 people is withheld.

mod changes;
mod count;
mod dump;
mod edition;
mod file;
mod movement;
mod once;
mod pairs;
mod privacy;
mod report;
mod role_careers;
mod role_dates;
mod role_log;
mod role_series;
mod role_stints;
#[cfg(test)]
mod role_tests;
mod roles;
mod tables;
mod tally;
#[cfg(test)]
mod tests;

use anyhow::{Context, Result};
use clap::Subcommand;
use std::path::{Path, PathBuf};

#[derive(Debug, Subcommand)]
pub(crate) enum PeopleStep {
    /// Count the edits of each account per month, in one private file per edition
    Count {
        #[arg(required = true)]
        wikis: Vec<String>,
        #[command(flatten)]
        run: Run,
    },
    /// Make the published tables from every edition that has been counted
    Tables {
        #[command(flatten)]
        run: Run,
    },
    /// Make the published tables about admins and other roles
    Roles {
        #[command(flatten)]
        run: Run,
    },
}

#[derive(Clone, Debug, clap::Args)]
pub(crate) struct Run {
    /// The month that the history ends with, such as 2026-11
    #[arg(long)]
    version: String,
    #[arg(long, default_value_t = 3)]
    workers: usize,
    /// Mounted copy of https://dumps.wikimedia.org/other/
    #[arg(long, default_value = "/public/dumps/public/other")]
    dumps_dir: PathBuf,
    /// Mounted copy of https://dumps.wikimedia.org/
    #[arg(long, default_value = "/public/dumps/public")]
    logs_dir: PathBuf,
}

impl Run {
    /// Months from January 2001 up to the end of the version.
    fn months(&self) -> Result<usize> {
        let last = crate::article_themes::month_index(&self.version);
        Ok(last.context("the version is not a month")? + 1)
    }
}

pub(crate) fn run(step: &PeopleStep, data_dir: &Path, output_dir: &Path) -> Result<()> {
    match step {
        PeopleStep::Count { wikis, run } => count::editions(wikis, run, &private(data_dir, run)),
        PeopleStep::Tables { run } => {
            tables::write(run, &private(data_dir, run), &output_dir.join("_people"))
        }
        PeopleStep::Roles { run } => {
            roles::write(run, &private(data_dir, run), &output_dir.join("_roles"))
        }
    }
}

fn private(data_dir: &Path, run: &Run) -> PathBuf {
    data_dir.join("people").join(&run.version)
}

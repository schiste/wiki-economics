use anyhow::Result;
use polars::prelude::DataFrame;

/// Joins small consecutive batches into row groups of at most `limit` rows.
///
/// Inputs such as monthly patrol partitions hold a few dozen rows each. Writing
/// every batch as its own row group makes the footer larger than the data, and
/// browsers download that footer. Holds at most `limit` rows between pushes.
pub(crate) struct RowGroupBuffer {
    limit: usize,
    pending: Option<DataFrame>,
}

impl RowGroupBuffer {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            limit,
            pending: None,
        }
    }

    /// Queue `batch`; return the previous rows once `batch` no longer fits.
    pub(crate) fn push(&mut self, batch: DataFrame) -> Result<Option<DataFrame>> {
        match self.pending.as_mut() {
            Some(pending) if pending.height() + batch.height() <= self.limit => {
                pending.vstack_mut(&batch)?;
                Ok(None)
            }
            _ => {
                let full = self.take();
                self.pending = Some(batch);
                Ok(full)
            }
        }
    }

    /// Return the queued rows as one contiguous frame, so they form one group.
    pub(crate) fn take(&mut self) -> Option<DataFrame> {
        self.pending.take().map(|mut frame| {
            frame.rechunk_mut();
            frame
        })
    }
}

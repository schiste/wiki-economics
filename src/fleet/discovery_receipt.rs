use anyhow::Result;

pub(crate) fn current_or_false(result: Result<bool>, wiki: &str, snapshot: &str) -> bool {
    match result {
        Ok(current) => current,
        Err(error) => {
            tracing::warn!(
                wiki,
                snapshot,
                error = %format!("{error:#}"),
                "core receipts are not eligible for a fleet-discovery no-op"
            );
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receipt_errors_are_a_discovery_cache_miss() {
        assert!(!current_or_false(
            Err(anyhow::anyhow!("receipt verification failed")),
            "nlwiki",
            "2026-03",
        ));
    }
}

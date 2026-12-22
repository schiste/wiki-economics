/** The server compared a number with the last publication and it moved too much. */
export const isUnusualNumber = ({code}) => /^unexpected_.+_change$/.test(code);
/** A result file, its format or its calculation is not what was recorded. */
export const isFileProblem = ({code}) => /_metric_(?:receipt_invalid|schema_mismatch|algorithm_mismatch)$/.test(code);

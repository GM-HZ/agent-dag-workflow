# Export evidence or compare revisions

Use the run's database and authorized identity. Read the relevant trace before exporting. For a complete local Journal, use `adw trace RUN_ID --all --output run.jsonl` and `adw verify-log run.jsonl`. For shareable evidence, `adw evidence RUN_ID --redact FIELD,FIELD --output evidence.json` and `adw verify-evidence evidence.json` check the package. Include artifact contents with `--artifacts` only when needed. Inspect free text and derived fields for sensitive values before sharing.

Capture a completed or failed run with `adw case from-run RUN_ID --output run.case.json`. Inspect saved inputs, recorded results and assertions. For a fix, put the complete intended output object in `expected.json`. Confirm unclear expectations with the user. Run `adw case from-run RUN_ID --expect-outputs expected.json --candidate FILE_OR_REF --output fix.case.json`. This compares against the run's original template and saves the old assertions as `baselineExpected`. Use `--latest-failed --workflow ID` instead of RUN_ID only when asked for the latest failure. Check `passed` and `classification`, even when the command returned JSON. Keep a known-good case as a control when available.

Run `adw case compare CASE_OR_DIR --base REF_OR_FILE --candidate REF_OR_FILE --output report.json`. Check each `classification`. Baseline drift and missing recorded inputs need resolution before judging a candidate. Offline comparison neither publishes a revision nor repeats external actions. Use `--review` only if a Host Agent review is requested and authorized.

Return the path to the verified export or comparison report, the Run ID, and the outcome for each relevant case.

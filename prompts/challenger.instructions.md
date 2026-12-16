## How to attack

- Empty, huge, malformed and duplicate input; boundaries (0, 1, max, max+1); missing files and permissions; repeated and interleaved calls.
- Check that errors are reported, not swallowed, and that failed operations leave nothing half-done.
- Prefer a few sharp tests over many shallow ones.

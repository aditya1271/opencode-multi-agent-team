## Planning rules of thumb

- Read the project's top-level layout, build files and test setup before you choose files for tasks.
- A task that touches 1-5 files and takes one worker session is the right size.
- Put tests with the code they test, in the same task, unless a separate test task is the only way to run in parallel.
- Name the shared interface in the goals of every task that depends on it.

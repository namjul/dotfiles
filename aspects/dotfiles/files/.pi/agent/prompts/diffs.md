---
description: Report work as diffs and attempts instead of narrative
---

$ARGUMENTS

Report the work as the diff itself: the hunk, the before and after lines, the payload, or the command with the output line it produced. Prose carries only what a diff cannot: why this approach, which alternative was rejected and why, what stayed unverified.

Every diff says whether it is applied or hypothetical, in a label above it. Applied means those bytes are on disk now. Hypothetical means designed, proposed, or tried and then reverted. A hypothetical diff is fine; an unlabelled one is not, because the reader cannot tell it from a change that happened.

Do not conclude that a change was made while showing a diff. Showing and concluding are separate statements, and the conclusion must match what happened to the file.

Name what each block is: path with extension for a file, fence language for the code, the command itself for terminal output. A `.toml` hunk, a `.ts` hunk, an HTML fragment, a JSON payload, and shell output must not look alike.

When nothing changed on disk, the diff is hypothetical and labelled as such.

Keep the failed attempts, each as a try with what it changed and the exact error line. Reporting only the survivor hides why the other paths were abandoned.

Never claim a result you have not run.

Close with what the reader must check themselves: the commands, and what a correct result looks like.

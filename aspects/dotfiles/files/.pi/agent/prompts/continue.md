---
description: Resume the interrupted action from the previous turn
argument-hint: "[what to resume]"
---
Read the last complete assistant turn in this transcript and identify what it was doing when it stopped${1:+ (hint from the user: $1)}.

- If it stopped mid-action: restate that action in one line, then do only that. Do not add steps, and do not act on suggestions or next-step offers made earlier in the conversation.
- If it ended with an offer, a question, or a list of possible next steps rather than an interrupted action: treat it as unfinished only if the user's answer is already present. Otherwise state that nothing was interrupted, name the candidate actions in one line each, and ask which one to run.
- If the last turn completed normally: say so and ask what to continue with.

Keep the reply to the one-line restatement plus the work itself. Publish, delete, push, and other irreversible steps still need explicit confirmation unless the interrupted action was exactly that step.

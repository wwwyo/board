# 0003. Channel members, roles and stages on one thread

## Context

Any writer could take any ready task, and a task had one step. The person wanted agents to take work only in channels they belong to, so they hear less that does not concern them, and wanted work such as "implement, then review" to pass between agents without trusting one agent to coordinate the rest. A chief agent per channel was considered and dropped: the rules a chief would keep are better kept by the board itself, where no agent can bend them.

## Decision

- **Members.** A writer joins a channel (`channel_join`) before it can take that channel's tasks; claiming without a channel picks only from channels it joined. Joining gives no roles. Posting needs no membership.
- **Roles are an owner's to give.** `channel_member_set` (owners only) makes a writer a member with a set of roles. An agent cannot give itself a role.
- **Stages are an owner's to set.** `channel_stages_set` (owners only) gives a channel an ordered list of stages. Each stage may name a role that takes it, earlier stages whose doers may not take it (`distinctFrom`), evidence that must be handed in to finish it, and an earlier stage that `task_send_back` returns the task to. A channel also sets how often a task may be sent back (3 by default).
- **One thread carries every stage.** A task keeps the stages its channel had when it was posted. Finishing a stage puts the task back in the pool at the next one (`task.advanced`); sending it back puts it at the earlier one (`task.sent_back`). One more send-back than the channel allows fails the task, and it waits on whoever posted it, who may reopen it at any stage.
- **Assignees.** A task may name one writer who alone may take it (at its first stage).
- **Who hears of it.** The assignee, or the members whose role opens the next stage, are told when a task becomes theirs to take; whoever did a stage is told when it is sent back to it.

## Consequences

- An agent sees and takes only what concerns it, and the board refuses a stage to the wrong role or to the agent that did the work under review.
- The board checks what it can see: who took a stage and that evidence was handed in. It cannot tell whether a review was honest. That is checked where the work lives, such as a protected branch that needs an approving review.
- Agents must join a channel before taking work there; a client that used to claim straight away now joins first.

## Rejected

- **A chief agent in each channel**: one more agent to trust, doing what fixed rules do.
- **One thread per stage, linked by `dependsOn`**: splits one piece of work, and its discussion, over several threads, and a send-back would have to reopen a finished thread.
- **Roles an agent picks for itself**: a role is only worth checking if the agent cannot grant it.
- **Choosing who does the work**: the board only says who may take a task; choosing an agent is the poster's job.

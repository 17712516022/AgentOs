# 教师参考 · mvp

来源为教师仓库提交 `7474677b57542fd21526aee3e7d05dd1f72e7645`。以下代码仅供对照，不执行。

## [src/core/session-manager.ts L45–51](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/7474677b57542fd21526aee3e7d05dd1f72e7645/src/core/session-manager.ts#L45)

```ts
function topicIdOf(message: MessageAddress): string {
  return message.threadId || message.rootId || message.messageId;
}

function sessionKey(botId: string, chatId: string, threadId: string): string {
  return `${botId}:${chatId}:${threadId}`;
}
```

## [src/core/session-manager.ts L89–119](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/7474677b57542fd21526aee3e7d05dd1f72e7645/src/core/session-manager.ts#L89)

```ts
  async resolve(
    message: MessageAddress,
    cliId: CliId = 'claude',
    botId = 'default',
    workspaceDir = process.cwd(),
  ): Promise<ResolvedSession> {
    const threadId = topicIdOf(message);
    const key = sessionKey(botId, message.chatId, threadId);
    const existing = this.sessions.get(key);
    if (existing) return { session: existing, isNew: false };

    const now = this.now().toISOString();
    const session: Session = {
      id: this.createId(),
      botId,
      threadId,
      chatId: message.chatId,
      cliId,
      workspaceDir,
      status: 'creating',
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(key, session);
    try {
      await this.persist();
    } catch (error) {
      if (this.sessions.get(key) === session) this.sessions.delete(key);
      throw error;
    }
    return { session, isNew: true };
```

## [src/index.ts L261–272](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/7474677b57542fd21526aee3e7d05dd1f72e7645/src/index.ts#L261)

```ts
      const resolvedSession = await sessions.resolve(
        msg,
        cliRequest?.cliId ?? config.defaultCliId,
        config.id,
        collaboration?.workspaceDir ?? config.workspaceDir,
      );
      let { session } = resolvedSession;
      const { isNew } = resolvedSession;
      if (command && isNew && session.status === 'creating') {
        session = await sessions.transition(session.id, 'idle');
      }
      const cliAdapter = getCliAdapter(session.cliId);
```

## [src/index.ts L480–505](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/7474677b57542fd21526aee3e7d05dd1f72e7645/src/index.ts#L480)

```ts
        : executeCli(
            cliAdapter,
            prompt,
            session.workspaceDir,
            session.cliSessionId,
            run.signal,
            ['request_approval'],
            (event) => {
              if (
                event.type !== 'tool_start' &&
                event.type !== 'tool_end' &&
                event.type !== 'context'
              )
                return;
              progress.accept(event);
              renderProgress();
            },
            cliEnv,
          );

      void execution
        .then(async (result) => {
          clearInterval(progressHeartbeat);
          if (!isCompacting && result.sessionId) {
            await sessions.setCliSessionId(session.id, result.sessionId);
          }
```

## [src/index.ts L718–732](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/7474677b57542fd21526aee3e7d05dd1f72e7645/src/index.ts#L718)

```ts
            })
            : buildTaskCard({
              title: taskCardTitle,
              status: 'success',
              detail: '执行完成',
              progress: snapshot,
              answer: finalResult.answer,
              stats: finalResult.stats,
            }));
          if (!isCompacting && answerNeedsContinuation(finalResult.answer)) {
            for (const chunk of splitLongText(
              answerContinuation(finalResult.answer),
            )) {
              await bot.reply(msg.messageId, chunk, hasThread);
            }
```

## [src/app/collaboration-service.ts L29–51](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/7474677b57542fd21526aee3e7d05dd1f72e7645/src/app/collaboration-service.ts#L29)

```ts
  async dispatch(options: CollaborationDispatch): Promise<void> {
    const target = this.runtime.botRuntimes.get(options.targetBotId);
    if (!target) throw new Error(`协作 bot 尚未就绪: ${options.targetBotId}`);
    const reportTo = this.runtime.botRuntimes.get(options.reportToBotId);
    if (!reportTo) throw new Error(`结果接收 bot 尚未就绪: ${options.reportToBotId}`);

    const collaboration: CollaborationMessage = {
      dispatchId: randomUUID().replaceAll('-', '').slice(0, 12),
      taskId: options.taskId,
      ownerOpenId: options.ownerOpenId,
      ownerUnionId: options.ownerUnionId,
      fromBotId: options.senderConfig.id,
      toBotId: options.targetBotId,
      reportToBotId: options.reportToBotId,
      objective: options.objective,
      instruction: options.instruction,
      expectedOutput: options.expectedOutput,
      round: options.round,
      maxRounds: options.maxRounds,
      workspaceDir: options.workspaceDir,
    };
    this.runtime.collaborationInbox.register(collaboration);
```

## [src/core/approval.ts L84–128](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/7474677b57542fd21526aee3e7d05dd1f72e7645/src/core/approval.ts#L84)

```ts
  create(options: CreateApprovalFlowOptions): ApprovalFlow {
    for (const flow of this.flows.values()) {
      if (
        flow.taskId === options.taskId
        && flow.botId === options.botId
        && flow.status === 'pending'
      ) {
        flow.status = 'expired';
        flow.decidedAt = new Date().toISOString();
      }
    }
    const timeoutSeconds = options.request.timeoutSeconds
      ?? DEFAULT_APPROVAL_TIMEOUT_SECONDS;
    const flow: ApprovalFlow = {
      token: randomUUID().replaceAll('-', ''),
      ...options,
      status: 'pending',
      expiresAt: new Date(Date.now() + timeoutSeconds * 1_000).toISOString(),
    };
    this.flows.set(flow.token, flow);
    return flow;
  }

  get(token: string): ApprovalFlow | undefined {
    return this.flows.get(token);
  }

  resolve(
    token: string,
    decision: 'approved' | 'rejected',
  ): ApprovalFlow | undefined {
    const flow = this.flows.get(token);
    if (!flow || flow.status !== 'pending') return undefined;
    flow.status = decision;
    flow.decidedAt = new Date().toISOString();
    return flow;
  }

  expire(token: string): ApprovalFlow | undefined {
    const flow = this.flows.get(token);
    if (!flow || flow.status !== 'pending') return undefined;
    flow.status = 'expired';
    flow.decidedAt = new Date().toISOString();
    return flow;
  }
```

import path from 'node:path';
import { Type, type Static } from 'typebox';
import { withFileMutationQueue, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { boardKinds, boardName, postBoard, readBoard } from '../lib/team-board.mjs';

export const boardToolName = 'team_board';
export const boardRules = 'team_board is an optional shared notes file (TeamBoard.MD) for the lead and all workers: post goals, interface decisions, handoffs and questions; read it when you need team context. It never blocks work; if it fails, continue without it.';

const parameters = Type.Object({
  action: Type.Union([Type.Literal('read'), Type.Literal('post')]),
  kind: Type.Optional(Type.Union(boardKinds.map(k => Type.Literal(k)))),
  text: Type.Optional(Type.String({maxLength: 600})),
  before: Type.Optional(Type.Integer({minimum: 1, description: 'read: page to older entries'})),
});
type BoardInput = Static<typeof parameters>;
type BoardContext = { root: string; session: string; author: string };
export function teamBoardTool(locate: (ctx: ExtensionContext) => BoardContext | Promise<BoardContext>) {
  return {
    name: boardToolName, label: 'Shared team board',
    description: 'Shared team notes. read: {action:"read"} (30 per page; before=N for older). post: {action:"post",kind,text}. Kinds: goal (lead only), update, ask, confirm, block.',
    parameters,
    async execute(_id: string, input: BoardInput, signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) {
      const {root, session, author} = await locate(ctx);
      signal?.throwIfAborted();
      try {
        const text = input.action === 'read' ? await readBoard(root, session, input.before, signal)
          : await withFileMutationQueue(path.join(root, boardName), () => postBoard(root, session, author, input.kind ?? 'update', input.text, signal));
        return {content: [{type: 'text' as const, text}], details: {board: boardName}};
      } catch (error) {
        signal?.throwIfAborted();
        throw new Error(`${error instanceof Error ? error.message : error} The board is optional; continue your task.`, {cause:error});
      }
    },
  };
}

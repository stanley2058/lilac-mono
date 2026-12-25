import { Result } from "better-result";

import type {
  StartOutputOpts,
  SurfaceAdapter,
  SurfaceOperationResult,
  SurfaceOutputStream,
} from "../../src/adapter";
import type {
  ContentOpts,
  LimitOpts,
  MsgRef,
  SendOpts,
  SessionRef,
  SurfaceMessage,
  SurfaceSelf,
  SurfaceSession,
} from "../../src/types";
import { SurfaceAdapterTestBase } from "./surface-adapter-test-base";

export class SurfaceAdapterStub extends SurfaceAdapterTestBase implements SurfaceAdapter {
  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {}

  async getSelf(): Promise<SurfaceSelf> {
    return { platform: "discord", userId: "bot", userName: "lilac" };
  }

  async listSessions(): Promise<SurfaceOperationResult<SurfaceSession[]>> {
    return Result.ok([]);
  }

  async startOutput(
    _sessionRef: SessionRef,
    _opts?: StartOutputOpts,
  ): Promise<SurfaceOperationResult<SurfaceOutputStream>> {
    throw new Error("Test adapter does not implement output streams");
  }

  async sendMsg(
    sessionRef: SessionRef,
    _content: ContentOpts,
    _opts?: SendOpts,
  ): Promise<SurfaceOperationResult<MsgRef>> {
    return Result.ok({ ...sessionRef, messageId: "message" });
  }

  async readMsg(_msgRef: MsgRef): Promise<SurfaceOperationResult<SurfaceMessage | null>> {
    return Result.ok(null);
  }

  async listMsg(
    _sessionRef: SessionRef,
    _opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
    return Result.ok([]);
  }

  async editMsg(_msgRef: MsgRef, _content: ContentOpts): Promise<SurfaceOperationResult<void>> {
    return Result.ok(undefined);
  }

  async deleteMsg(_msgRef: MsgRef): Promise<SurfaceOperationResult<void>> {
    return Result.ok(undefined);
  }

  async getReplyContext(
    _msgRef: MsgRef,
    _opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
    return Result.ok([]);
  }

  async addReaction(_msgRef: MsgRef, _reaction: string): Promise<SurfaceOperationResult<void>> {
    return Result.ok(undefined);
  }

  async removeReaction(_msgRef: MsgRef, _reaction: string): Promise<SurfaceOperationResult<void>> {
    return Result.ok(undefined);
  }

  async listReactions(_msgRef: MsgRef): Promise<SurfaceOperationResult<string[]>> {
    return Result.ok([]);
  }
}

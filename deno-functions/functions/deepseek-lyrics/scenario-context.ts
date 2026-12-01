import type { LyricsModel } from "./model.ts";
import type { RequestBody } from "./types.ts";

export type LyricsScenarioContext = {
  body: RequestBody;
  callModel: LyricsModel;
  saveLyrics: (prompt: string, lyrics: string) => PromiseLike<unknown>;
};

type SunoMediaFields = Partial<Record<
  | "sourceAudioUrl" | "source_audio_url" | "audioUrl" | "audio_url"
  | "sourceStreamAudioUrl" | "source_stream_audio_url" | "streamAudioUrl" | "stream_audio_url"
  | "sourceImageUrl" | "source_image_url" | "imageUrl" | "image_url",
  unknown
>>;

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("http");
}

function directAudioCandidates(record: SunoMediaFields) {
  return [record.sourceAudioUrl, record.source_audio_url, record.audioUrl, record.audio_url];
}

export function hasDirectAudioSource(record: SunoMediaFields) {
  return directAudioCandidates(record).some(isHttpUrl);
}

export function getSunoAudioUrls(record: SunoMediaFields): string[] {
  return [
    ...directAudioCandidates(record),
    record.sourceStreamAudioUrl, record.source_stream_audio_url,
    record.streamAudioUrl, record.stream_audio_url,
  ].filter(isHttpUrl);
}

export function getSunoCoverUrls(record: SunoMediaFields): string[] {
  return [
    record.sourceImageUrl, record.source_image_url,
    record.imageUrl, record.image_url,
  ].filter(isHttpUrl);
}

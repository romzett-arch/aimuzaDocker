import assert from 'node:assert/strict';
import test from 'node:test';

process.env.JWT_SECRET ??= 'studio-track-reuse-tests-only-secret';
const { studioTrackDto } = await import('../src/services/studio-tracks.js');

const lyrics = '[Куплет]\nТекст песни';
const style = 'Акустическая гитара и мягкий вокал';

test('Studio restores a site custom track with lyrics and style in separate fields', () => {
  const track = studioTrackDto({
    description: lyrics,
    lyrics,
    generation_params: { customMode: true, prompt: lyrics, style, vocalGender: 'f', duration: 90 },
  });
  assert.equal(track.prompt, style);
  assert.equal(track.reuseSettings.mode, 'custom');
  assert.equal(track.reuseSettings.lyrics, lyrics);
  assert.equal(track.reuseSettings.style, style);
  assert.equal(track.reuseSettings.prompt, '');
  assert.equal(track.reuseSettings.vocalGender, 'f');
  assert.equal(track.reuseSettings.duration, 90);
});

test('Studio restores its own custom track and preserves tempo and exclusions', () => {
  const track = studioTrackDto({
    description: lyrics,
    generation_params: { mode: 'custom', lyrics, style, tempo: 100, negativeTags: 'барабаны' },
  });
  assert.equal(track.prompt, style);
  assert.equal(track.reuseSettings.lyrics, lyrics);
  assert.equal(track.reuseSettings.tempo, 100);
  assert.equal(track.reuseSettings.negativeTags, 'барабаны');
});

test('missing style never falls back to the same lyrics', () => {
  const track = studioTrackDto({
    description: lyrics + '\n\n[generation_variant: 1]',
    lyrics,
    generation_params: { mode: 'custom', lyrics },
  });
  assert.equal(track.prompt, '');
  assert.equal(track.reuseSettings.style, '');
});

test('simple tracks from both generators restore their saved description', () => {
  for (const mode of [{ mode: 'simple' }, { customMode: false }]) {
    const track = studioTrackDto({
      description: 'Позднее описание',
      generation_params: { ...mode, prompt: style, instrumental: true },
    });
    assert.equal(track.reuseSettings.mode, 'simple');
    assert.equal(track.reuseSettings.prompt, style);
    assert.equal(track.reuseSettings.instrumental, true);
  }
});

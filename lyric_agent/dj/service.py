"""Milestone 4: the DJ inside the app (server side).

The browser keeps the user's audio files and plays them itself. For analysis and rendering
the server needs the bytes, so each chosen file is copied to a private temp folder for this
session only (deleted when the server stops), like the transcriber's uploads. What persists
under the ignored data folder is derived: analyses and stems (milestone 1) and, per set, the
plan plus the rendered transition windows (a few seconds of audio each) that the browser
plays between the untouched originals.
"""
import hashlib
import importlib.util
import json
import math
import os
import re
import tempfile
import uuid
from pathlib import Path
from ..listen import SHA256, UploadCache
from . import setagent

AUDIO_SUFFIXES = {'.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus', '.aiff', '.aif', '.webm'}
NEEDS = ('numpy', 'scipy', 'librosa', 'soundfile', 'pyloudnorm', 'torch', 'demucs', 'pedalboard')
SET_ID = re.compile(r'[a-f0-9]{16}')
XFADE = 0.03  # must match mixer.XFADE


class DJUploads(UploadCache):
    """Session-only copies of the user's chosen files, named <sha256><suffix> so decoders
    that go by extension work. Kept for 8 hours, at most 24 files."""

    def __init__(self):
        super().__init__(keep=24, ttl=8 * 3600)

    def save(self, stream, length, expected, suffix=''):
        final = super().save(stream, length, expected)
        suffix = suffix.lower() if suffix.lower() in AUDIO_SUFFIXES else ''
        if suffix:
            named = final.with_suffix(suffix)
            os.replace(final, named)
            with self.lock:
                self.files[expected] = (named, self.files[expected][1])
            return named
        return final


def available():
    return all(importlib.util.find_spec(name) for name in NEEDS)


def playback(plan, offset):
    """What the browser needs to play transition `plan` whose track A starts at set time
    `offset`: where it sits, and how set time maps back to each track's own time so the
    stage can follow the lyrics (A's until the handoff, then B's)."""
    cues = plan['cues']
    if 'overlap' in plan:
        mix = plan['overlap']['mix']
        a_map = {'set': [offset + m for m in mix], 'track': plan['overlap']['a_src']}
        b_map = {'set': [offset + m for m in mix], 'track': plan['overlap']['b_src']}
        handoff = plan['vocals'].get('a_vocal_fade_at')
        if handoff is None:
            sung = [s for s, _ in plan['vocals'].get('b_mask_mix') or [] if cues['mix_start'] <= s <= cues['mix_end']]
            handoff = sung[0] if sung else (cues['mix_start'] + cues['mix_end']) / 2
    else:
        a_map = {'set': [offset + cues['mix_start'], offset + cues['mix_end']],
                 'track': [cues['mix_start'], cues['mix_end']]}
        b_map = {'set': [offset + cues['b_drop'], offset + cues['mix_end']],
                 'track': [cues['mix_in_b'], cues['b_resume']]}
        handoff = cues['b_drop']
    return {'start': round(offset + cues['mix_start'], 4), 'end': round(offset + cues['mix_end'], 4),
            'handoff': round(offset + handoff, 4),
            'a_map': {k: [round(x, 4) for x in v] for k, v in a_map.items()},
            'b_map': {k: [round(x, 4) for x in v] for k, v in b_map.items()}}


def browser_set(set_id, result, timeline, gains_db, extra=None):
    """The set as the browser plays it: tracks with gains, untouched spans, transitions."""
    tracks = [dict(t, index=k, gain_db=gains_db[k]) for k, t in enumerate(result['tracks'])]
    spans = []
    for span in timeline['spans']:
        k = span['track']
        first, last = k == 0, k == len(tracks) - 1
        start = span['from'] - (0 if first else XFADE)
        end = span['to'] + (0 if last else XFADE)
        spans.append({'track': k, 'from': round(start, 4), 'to': round(end, 4),
                      'at': round(timeline['offsets'][k] + start, 4), 'fade_in': not first, 'fade_out': not last})
    transitions = []
    for k, tr in enumerate(result['transitions']):
        transitions.append(dict(playback(tr['plan'], timeline['offsets'][k]), index=k, strategy=tr['plan']['strategy'],
                                reason=tr['reason'], audio=f'/api/dj/sets/{set_id}/t{k}.wav'))
    payload = {'id': set_id, 'title': result['title'], 'description': result['description'], 'brief': result['brief'],
               'model': result['model'], 'created': result['created'], 'metrics': result['metrics'],
               'tokens': result['tokens'], 'seconds': result['seconds'], 'length': round(timeline['length'], 3),
               'xfade': XFADE, 'target_lufs': timeline.get('target_lufs'), 'tracks': tracks, 'spans': spans,
               'transitions': transitions}
    if extra:
        payload.update(extra)
    return payload


class DJService:
    def __init__(self, store, root, analyze=None, agent=setagent.SetAgent, renderer=None):
        self.store, self.root = store, Path(root)
        self.sets_dir = self.root / 'data' / 'dj' / 'sets'
        self.uploads = DJUploads()
        self.names = {}
        self._analyze, self.agent, self._renderer = analyze, agent, renderer

    @property
    def available(self):
        return available()

    def analyze(self, path, name, progress=lambda message: None):
        if self._analyze:
            return self._analyze(path, name=name, progress=progress)
        from .analysis import analyze
        return analyze(path, name=name, progress=progress)

    def receive(self, stream, length, sha, name):
        if not SHA256.fullmatch(sha or ''):
            raise ValueError('A SHA-256 audio fingerprint is required.')
        name = Path(name or 'audio').name[:200]
        path = self.uploads.save(stream, length, sha, Path(name).suffix)
        self.names[sha] = name
        return path

    def ingest_file(self, path, name=None):
        """Hash a local temp file and store a session copy in uploads, returning its SHA-256."""
        path = Path(path)
        digest = hashlib.sha256()
        with open(path, 'rb') as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b''):
                digest.update(chunk)
        sha = digest.hexdigest()
        size = path.stat().st_size
        label = Path(name or path.name).name[:200]
        with open(path, 'rb') as handle:
            self.uploads.save(handle, size, sha, path.suffix)
        self.names[sha] = label
        return sha

    def audio_file(self, sha):
        if not SHA256.fullmatch(sha or ''):
            raise ValueError('A SHA-256 audio fingerprint is required.')
        return self.uploads.path(sha)

    def _path(self, sha):
        path = self.uploads.path(sha)
        if path is None:
            raise ValueError('That song is no longer loaded on the server (it restarted or the session expired). '
                             'Add the file again.')
        return path

    def _track(self, sha, progress=lambda message: None):
        """Analysis with the vocal mask widened by timed lyrics when a translation of this
        exact file exists, plus its library link."""
        from .analysis import with_lyrics
        result = self.analyze(self._path(sha), self.names.get(sha), progress)
        result['_path'] = str(self._path(sha))
        link = setagent.link_library(self.store, [result])[0]
        lines = setagent.timed_lines(link)
        if lines:
            result = dict(with_lyrics(result, lines), _path=result['_path'])
        return result, link

    def analyze_task(self, sha):
        if not SHA256.fullmatch(sha or ''):
            raise ValueError('A SHA-256 audio fingerprint is required.')
        self._path(sha)

        def task(emit, gate):
            emit({'kind': 'progress', 'message': 'Analyzing (stems take ~25 s the first time)'})
            result, link = self._track(sha, lambda message: emit({'kind': 'progress', 'message': message}))
            facts = setagent.track_facts(sha[:8], result, link)
            return {'sha256': sha, 'file': result['file'], 'duration': result['duration'],
                    'artifact_id': (link or {}).get('artifact', {}).get('id'), 'link': (link or {}).get('how'),
                    'facts': facts}
        return task

    def plan_task(self, shas, brief, model):
        if not isinstance(shas, list) or not 2 <= len(shas) <= setagent.MAX_TRACKS:
            raise ValueError(f'Choose 2 to {setagent.MAX_TRACKS} songs.')
        if len(set(shas)) != len(shas) or not all(isinstance(s, str) and SHA256.fullmatch(s) for s in shas):
            raise ValueError('Each song may appear once.')
        if brief is not None and (not isinstance(brief, str) or len(brief) > 500):
            raise ValueError('Keep the brief under 500 characters.')
        for sha in shas:
            self._path(sha)

        def task(emit, gate):
            pairs = [self._track(sha) for sha in shas]
            analyses, links = [a for a, _ in pairs], [l for _, l in pairs]
            result = self.agent(model, analyses, links, emit=emit).run(brief or '')
            for t in result['tracks']:
                t['duration'] = next(a['duration'] for a in analyses if a['sha256'] == t['sha256'])
                t.pop('path', None)  # temp paths stay on the server
            return self.render(result, analyses, emit)
        return task

    def mix_auto_tracks(self, playlist, youtube_audio, model, emit=lambda event: None):
        """Download curated YouTube tracks into session temp storage, analyze them, plan
        clash-free transitions with SetAgent, and render the transition windows."""
        curated = playlist.get('tracks') or []
        if len(curated) < 2:
            raise ValueError('Auto-DJ needs at least 2 songs to mix.')
        ingested = []  # [(sha, meta)]
        seen_shas = set()
        with tempfile.TemporaryDirectory(prefix='lyric-agent-autodj-') as tmp:
            for i, track in enumerate(curated, 1):
                emit({'kind': 'progress',
                      'message': f'Downloading song {i} of {len(curated)}: {track["title"]}…'})
                try:
                    downloaded = youtube_audio.fetch(track['video_id'], tmp, track.get('duration') or None)
                    safe_name = f"{track.get('artist', '')} - {track['title']}".strip(' -') + downloaded.suffix
                    sha = self.ingest_file(downloaded, safe_name)
                except ValueError as exc:
                    emit({'kind': 'notice', 'message': f'Skipped “{track["title"]}” ({exc})'})
                    continue
                if sha in seen_shas:
                    continue
                seen_shas.add(sha)
                ingested.append((sha, track))
        if len(ingested) < 2:
            raise ValueError('Could not download at least 2 songs to mix. Try another genre or mood.')

        analyses, links = [], []
        meta_by_sha = {}
        for i, (sha, track) in enumerate(ingested, 1):
            emit({'kind': 'progress',
                  'message': f'Analyzing {i} of {len(ingested)}: {track["title"]} (stems take ~25 s the first time)…'})
            analysis, link = self._track(
                sha, lambda msg, idx=i, n=len(ingested), t=track['title']: emit(
                    {'kind': 'progress', 'message': f'[{idx}/{n}] {t}: {msg}'}))
            analyses.append(analysis)
            links.append(link)
            meta_by_sha[sha] = track

        brief = f"{playlist.get('mood', '')} {playlist.get('genre', '')} set. {playlist.get('description', '')}".strip()[:500]
        emit({'kind': 'progress', 'message': 'Ordering songs and choosing clash-free DJ transitions…'})
        result = self.agent(model, analyses, links, emit=emit).run(brief)
        for t in result['tracks']:
            sha = t['sha256']
            meta = meta_by_sha.get(sha) or {}
            t['duration'] = next(a['duration'] for a in analyses if a['sha256'] == sha)
            if meta.get('title'):
                t['title'] = meta['title']
            if meta.get('artist'):
                t['artist'] = meta['artist']
            if meta.get('video_id'):
                t['video_id'] = meta['video_id']
            if meta.get('channel'):
                t['channel'] = meta['channel']
            if meta.get('reason'):
                t['reason'] = meta['reason']
            t['source'] = 'youtube'
            t['audio'] = f'/api/dj/audio/{sha}'
            t.pop('path', None)
        extra = {'kind': 'youtube_mix', 'genre': playlist.get('genre', ''), 'mood': playlist.get('mood', '')}
        return self.render(result, analyses, emit, extra=extra)

    def render(self, result, analyses, emit=lambda event: None, extra=None):
        """Render every transition window for the browser and save the set."""
        by_sha = {a['sha256']: a for a in analyses}
        ordered = [by_sha[t['sha256']] for t in result['tracks']]
        plans = [tr['plan'] for tr in result['transitions']]
        set_id = uuid.uuid4().hex[:16]
        folder = self.sets_dir / set_id
        folder.mkdir(parents=True, exist_ok=True)
        render = self._renderer or render_windows
        timeline, gains_db = render(plans, ordered, folder,
                                    lambda k: emit({'kind': 'progress', 'message': f'Rendering transition {k + 1} of {len(plans)}'}))
        payload = browser_set(set_id, result, timeline, gains_db, extra=extra)
        (folder / 'set.json').write_text(json.dumps({'set': payload, 'agent': result}, ensure_ascii=False))
        emit({'kind': 'complete', 'message': 'Set ready', 'tokens': result['tokens'], 'seconds': result['seconds']})
        return payload

    def list_sets(self):
        out = []
        for path in sorted(self.sets_dir.glob('*/set.json'), key=lambda p: p.stat().st_mtime, reverse=True)[:30]:
            data = json.loads(path.read_text())['set']
            out.append({k: data[k] for k in ('id', 'title', 'created', 'length')} |
                       {'tracks': [{'title': t['title'], 'sha256': t['sha256'], 'file': t['file']} for t in data['tracks']]})
        return out

    def get_set(self, set_id):
        if not SET_ID.fullmatch(set_id or ''):
            raise ValueError('Invalid set id.')
        path = self.sets_dir / set_id / 'set.json'
        return json.loads(path.read_text())['set'] if path.exists() else None

    def transition_file(self, set_id, k):
        if not SET_ID.fullmatch(set_id or '') or not re.fullmatch(r'\d{1,2}', str(k)):
            raise ValueError('Invalid transition.')
        path = self.sets_dir / set_id / f't{int(k)}.wav'
        return path if path.exists() else None


def render_windows(plans, analyses, folder, progress=lambda k: None):
    """Each transition window at its track's set level, with 30 ms edge fades, as 16-bit WAV."""
    import numpy as np
    import soundfile
    from . import stems as stem_io
    from .mixer import XFADE as MIX_XFADE, limit, set_gains, set_timeline, transition
    assert MIX_XFADE == XFADE
    timeline = set_timeline(plans, [a['duration'] for a in analyses])
    gains, target = set_gains(analyses)
    timeline['target_lufs'] = target
    audios = {}
    x = int(round(XFADE * stem_io.SAMPLE_RATE))
    ramp = ((1 - np.cos(np.linspace(0, np.pi, x))) / 2).astype('float32')
    for k, plan in enumerate(plans):
        progress(k)
        for i in (k, k + 1):
            if i not in audios:
                audios[i] = stem_io.load_audio(analyses[i]['_path'])
        audios.pop(k - 1, None)
        region, _, _, _ = transition(plan, analyses[k], analyses[k + 1], audios[k], audios[k + 1],
                                     b_gain=gains[k + 1] / gains[k])
        region = limit(region * gains[k], ceiling_db=-1.0)
        region[:, :x] *= ramp
        region[:, -x:] *= ramp[::-1]
        soundfile.write(folder / f't{k}.wav', region.T, stem_io.SAMPLE_RATE, subtype='PCM_16')
    return timeline, [round(20 * math.log10(g), 2) for g in gains]

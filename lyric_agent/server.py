"""Loopback-only prototype server using Python's standard library."""
import json
import os
import re
import threading
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from .core import Store
from .providers import AzureModel, LrcLib, OllamaModel, ProviderError, Wikidata, Wikipedia, YouTube
from .music_app import MusicApp, MusicAppError
from .explain import Explainer, cache_key as explanation_key
from .romanize import STYLES, Romanizer, romanization_items
from .agent import Agent, NeedsUserInput, PlaybackGate
from .matching import match_record
from .local_audio import LocalLyrics, validate_track
from .languages import LANGUAGES
from .listen import Listener, Transcriber, UploadCache, YouTubeAudio, vocals_available
from .dj.service import DJService
from .dj.autodj import AutoDJAgent, DEFAULT_TRACKS, MAX_TRACKS, MIN_TRACKS, get_auto_set, list_auto_sets, save_auto_set
from .words import timing_task
from . import settings
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]


# LYRIC_AGENT_ENV lets tests and scratch servers use another settings file than the user's .env.
ENV_FILE = Path(os.getenv('LYRIC_AGENT_ENV') or ROOT / '.env')


def load_env():
    file = ENV_FILE
    if file.exists():
        for line in file.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                key, value = line.split('=', 1)
                os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_env()
# LYRIC_AGENT_DB lets tests run a second server against a scratch database.
STORE = Store(os.getenv('LYRIC_AGENT_DB') or ROOT / 'data' / 'lyrics.sqlite3')
LYRICS = LrcLib()
MODEL = AzureModel()
LOCAL = OllamaModel(os.getenv('LOCAL_MODEL', 'gemma4:12b'), os.getenv('LOCAL_MODEL_LABEL', 'Gemma 4 12B'))
MODELS = {'azure': MODEL, 'local': LOCAL}


def pick_model(body):
    """Which LLM runs this request: 'azure' (GPT-6 Luna) or 'local' (open-weight via Ollama)."""
    choice = body.get('model', 'azure')
    if choice not in MODELS:
        raise ValueError('Choose model "azure" or "local".')
    model = MODELS[choice]
    if not model.configured:
        hint = ('Open Settings (top right) to add your Azure endpoint, deployment name and API key.' if choice == 'azure' else
                f'Start Ollama and run: ollama pull {LOCAL.tag}')
        raise Unavailable(f'{model.label} is not available. {hint}')
    return model


def check_language(model, target):
    if target not in model.languages:
        raise ValueError(f'{model.label} does not support {target}. Choose another language or switch to '
                         f'{MODEL.label}.')


class Unavailable(Exception):
    pass


SETTINGS_LOCK = threading.Lock()


def save_settings(values, test=False):
    """Settings dialog: validate, write to .env, apply to the running server, optionally test."""
    updates = settings.clean(values)
    with SETTINGS_LOCK:
        if updates:
            settings.write_env(ENV_FILE, updates, ROOT / '.env.example')
            os.environ.update(updates)
            MODEL.__init__()  # re-reads endpoint, deployment and key
            if 'YOUTUBE_API_KEY' in updates:
                VIDEOS.key = updates['YOUTUBE_API_KEY']
                VIDEOS.exhausted_until = 0.0  # a new key has its own quota
    checks = {}
    if test:
        checks['azure'] = check(lambda: MODEL.complete([{'role': 'user', 'content': 'Reply with the word OK.'}], []),
                                MODEL.configured, 'Azure')
        checks['youtube'] = check(lambda: VIDEOS._get('videos', {'part': 'id', 'id': 'jNQXAC9IVRw'}), VIDEOS.configured, 'YouTube')  # 1 unit
    return {'saved': sorted(updates), 'settings': settings.summary(), 'checks': checks}


def check(call, configured, service):
    """One small real request, reported in words: {'ok': bool, 'message': str} or None if not set up."""
    if not configured:
        return None
    try:
        call()
        return {'ok': True, 'message': f'{service} is connected.'}
    except ProviderError as exc:
        status = getattr(exc, 'status', None)
        if status in (401, 403) or (status == 400 and service == 'YouTube'):  # YouTube: 400 keyInvalid
            hint = ('the key was refused. Copy KEY 1 from "Keys and Endpoint" for this resource.' if service == 'Azure' else
                    'the key was refused. Check that YouTube Data API v3 is enabled for the key\'s project.')
        elif status == 404 and service == 'Azure':
            hint = 'no deployment with that name was found at this endpoint. Use the deployment name, not the model name.'
        elif status is None:  # DNS failure, refused or dropped connection
            hint = ('could not reach that endpoint. Check the resource name in the address.' if service == 'Azure' else
                    'could not reach YouTube. Check your internet connection.')
        elif status == 429:
            hint = 'the key works but its quota is used up for now.'
        else:
            hint = str(exc)
        return {'ok': False, 'message': f'{service}: {hint}'}
    except Exception as exc:  # e.g. a ValueError from an unexpected answer
        return {'ok': False, 'message': f'{service}: {exc}'}
# Searches are cached (each costs daily YouTube quota); Wikidata names artists' official channels,
# whose uploads can be listed without search quota.
VIDEOS = YouTube(cache=STORE, artists=Wikidata(cache=STORE))
MUSIC = MusicApp()  # macOS Music app (the user's own Apple Music playback); unavailable elsewhere
WIKI = Wikipedia()
UPLOADS = UploadCache()
LISTENER = Listener(Transcriber(ROOT / 'data' / 'transcripts'), UPLOADS, YouTubeAudio())
DJ = DJService(STORE, ROOT)  # AI DJ: session-only uploads, derived stems/sets under data/dj
JOBS = {}
GATES = {}  # job id -> PlaybackGate (kept out of JOBS, which is serialized to the browser)
LOCK = threading.Lock()
VERIFY_SECONDS = 30
POOL = ThreadPoolExecutor(max_workers=2)


def start_job(task):
    with LOCK:
        if sum(j['status'] == 'running' for j in JOBS.values()) >= 2:
            raise ValueError('Two preparations are already running. Please wait.')
        if len(JOBS) >= 100:
            for old in list(JOBS):
                if JOBS[old]['status'] != 'running':
                    del JOBS[old]
                    break
        job_id = uuid.uuid4().hex
        JOBS[job_id] = {'id': job_id, 'status': 'running', 'events': [], 'artifact': None}
        GATES[job_id] = gate = PlaybackGate()
        for old in [k for k in GATES if k not in JOBS]:
            del GATES[old]

    def emit(event):
        with LOCK:
            JOBS[job_id]['events'].append(event)

    def work():
        try:
            artifact = task(emit, gate)
            with LOCK:
                JOBS[job_id].update(status='complete', artifact=artifact)
        except NeedsUserInput as exc:
            with LOCK:
                JOBS[job_id].update(status='needs_input', error=str(exc))
        except (ProviderError, ValueError) as exc:
            with LOCK:
                JOBS[job_id].update(status='failed', error=str(exc))
        except Exception:
            # Log type and stack (code locations only) so failures can be diagnosed; no request data.
            traceback.print_exc(limit=8)
            with LOCK:
                JOBS[job_id].update(status='failed', error='Unexpected processing error. Check the selected recording and retry.')
    POOL.submit(work)
    return job_id


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # No user queries, lyric text, or credentials in access logs.

    AUDIO_MIMES = {
        '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.webm': 'audio/webm',
        '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav',
        '.flac': 'audio/flac', '.aac': 'audio/aac', '.aif': 'audio/aiff', '.aiff': 'audio/aiff',
    }

    STATIC = {'/': ('index.html', 'text/html'), '/app.js': ('app.js', 'text/javascript'),
              '/music-player.mjs': ('music-player.mjs', 'text/javascript'),
              '/youtube-player.mjs': ('youtube-player.mjs', 'text/javascript'),
              '/tags.mjs': ('tags.mjs', 'text/javascript'),
              '/results.mjs': ('results.mjs', 'text/javascript'),
              '/music-app-player.mjs': ('music-app-player.mjs', 'text/javascript'),
              '/set-player.mjs': ('set-player.mjs', 'text/javascript'),
              '/style.css': ('style.css', 'text/css')}

    def respond(self, status, body, mime='application/json'):
        raw = json.dumps(body, ensure_ascii=False).encode() if mime == 'application/json' else body
        self.send_response(status)
        self.send_header('Content-Type', mime + ('; charset=utf-8' if mime.startswith(('text/', 'application/')) else ''))
        self.send_header('Content-Length', str(len(raw)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        # YouTube's official IFrame Player API is the only third-party script/frame.
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self' https://www.youtube.com; style-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; frame-src https://www.youtube-nocookie.com https://www.youtube.com; object-src 'none'; frame-ancestors 'none'; base-uri 'self'")
        # Embedded players require the page origin as referrer (YouTube error 153 otherwise).
        self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
        self.end_headers()
        self.wfile.write(raw)

    def allowed(self):
        host = self.headers.get('Host', '')
        expected = {f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'}
        origin = self.headers.get('Origin')
        return host in expected and (not origin or origin in {f'http://{h}' for h in expected})

    def do_GET(self):
        if not self.allowed():
            return self.respond(403, {'error': 'Local same-origin access only.'})
        parsed = urlparse(self.path)
        route = parsed.path
        try:
            if route in self.STATIC:
                filename, mime = self.STATIC[route]
                return self.respond(200, (ROOT / 'static' / filename).read_bytes(), mime)
            if route == '/api/status':
                return self.respond(200, {'azure_configured': MODEL.configured, 'model': MODEL.name or 'GPT-6 Luna deployment not configured',
                                          'models': [{'id': key, 'label': m.label, 'name': m.name, 'where': m.where,
                                                      'available': m.configured, 'languages': m.languages}
                                                     for key, m in MODELS.items()],
                                          'youtube_configured': VIDEOS.configured,
                                          'playback': ['youtube', 'local_audio'] + (['apple_music'] if MUSIC.available else []),
                                          'apple_music': {'available': MUSIC.available},
                                          'youtube_quota': VIDEOS.quota() | ({'message': VIDEOS.quota_message()}
                                                                             if VIDEOS.quota()['exhausted'] else {}),
                                          'transcription': {'available': LISTENER.available, 'model': LISTENER.model,
                                                            'youtube_audio': LISTENER.youtube.enabled,
                                                            'vocals': vocals_available()},
                                          'dj': {'available': DJ.available,
                                                 'youtube_mix': DJ.available and LISTENER.youtube.enabled},
                                          'settings': settings.summary(),
                                          'languages': LANGUAGES, 'lyrics_provider': 'LRCLIB'})
            if route == '/api/music/now':
                if not MUSIC.available:
                    return self.respond(503, {'error': 'Following the Music app needs macOS with the Music app.'})
                return self.respond(200, MUSIC.now())
            if route == '/api/library':
                query = (parse_qs(parsed.query).get('q') or [''])[0][:100]
                return self.respond(200, {'artifacts': STORE.list(query or None)})
            if route.startswith('/api/library/'):
                artifact = STORE.get(route.rsplit('/', 1)[-1])
                return self.respond(200 if artifact else 404, artifact or {'error': 'Artifact not found.'})
            if route == '/api/dj/sets':
                return self.respond(200, {'sets': DJ.list_sets()})
            if route == '/api/dj/auto':
                return self.respond(200, {'sets': list_auto_sets(ROOT)})
            if route.startswith('/api/dj/auto/'):
                data = get_auto_set(ROOT, route.rsplit('/', 1)[-1])
                return self.respond(200 if data else 404, data or {'error': 'Set not found.'})
            match = re.fullmatch(r'/api/dj/audio/([a-f0-9]{64})', route)
            if match:
                path = DJ.audio_file(match[1])
                if not path:
                    return self.respond(404, {'error': 'Temporary audio for this track is no longer on the server (it restarted or expired). Run Auto-DJ again to re-mix.'})
                mime = self.AUDIO_MIMES.get(path.suffix.lower(), 'application/octet-stream')
                return self.respond(200, path.read_bytes(), mime)
            match = re.fullmatch(r'/api/dj/sets/([a-f0-9]{16})/t(\d{1,2})\.wav', route)
            if match:
                path = DJ.transition_file(match[1], match[2])
                return self.respond(200, path.read_bytes(), 'audio/wav') if path else self.respond(404, {'error': 'Not found.'})
            if route.startswith('/api/dj/sets/'):
                data = DJ.get_set(route.rsplit('/', 1)[-1])
                return self.respond(200 if data else 404, data or {'error': 'Set not found.'})
            if route.startswith('/api/jobs/'):
                with LOCK:
                    job = JOBS.get(route.rsplit('/', 1)[-1])
                    return self.respond(200 if job else 404, job or {'error': 'Job not found.'})
            return self.respond(404, {'error': 'Not found.'})
        except ValueError as exc:
            self.respond(400, {'error': str(exc)})
        except ProviderError as exc:
            self.respond(502, {'error': str(exc)})
        except MusicAppError as exc:
            self.respond(409, {'error': str(exc)})

    def do_POST(self):
        if not self.allowed() or self.headers.get('X-Lyric-Agent') != '1':
            return self.respond(403, {'error': 'Local application requests only.'})
        if self.path == '/api/audio':
            return self.receive_audio()
        if self.path == '/api/dj/track':
            return self.receive_dj_track()
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size < 10000:
                raise ValueError('Invalid request size.')
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError('JSON object required.')
            if self.path.startswith('/api/jobs/') and self.path.endswith('/playback'):
                job_id = self.path.split('/')[3]
                video_id, playable, code = body.get('video_id'), body.get('playable'), body.get('code')
                if not isinstance(video_id, str) or (playable is not None and type(playable) is not bool) or (code is not None and type(code) is not int):
                    raise ValueError('Report video_id, playable, and an optional integer code.')
                with LOCK:
                    gate = GATES.get(job_id) if JOBS.get(job_id, {}).get('status') == 'running' else None
                if gate is None:
                    return self.respond(404, {'error': 'No running job to report to.'})
                gate.report(video_id, playable, code)
                return self.respond(200, {'recorded': True})
            if self.path.startswith('/api/library/') and self.path.endswith('/link'):
                artifact_id = self.path.split('/')[3]
                if not re.fullmatch(r'[a-f0-9]{24}', artifact_id):
                    raise ValueError('Invalid translation id.')
                artifact = STORE.get(artifact_id)
                if artifact is None:
                    return self.respond(404, {'error': 'That translation is not in your library.'})
                video = VIDEOS.video(VIDEOS.video_id_from(body.get('url') if isinstance(body.get('url'), str) else ''))
                delta = abs(video['duration'] - float(artifact.get('duration') or 0))
                if artifact['timing'] == 'timed' and delta > 2:
                    raise ValueError(f"That video is {video['duration']} s long but this translation's timing is for a "
                                     f"{float(artifact['duration']):.0f} s recording ({delta:.0f} s apart), so the lyrics "
                                     'would not line up. Link an upload of the same length (album audio or "Topic" uploads usually match).')
                music = {'provider': 'youtube', 'id': video['video_id'], 'duration': video['duration'],
                         'title': video['title'], 'channel': video['channel'], 'alternates': []}
                return self.respond(200, {'artifact': STORE.relink(artifact_id, music)})
            if self.path == '/api/settings':
                return self.respond(200, save_settings(body.get('values') or {}, body.get('test') is True))
            if self.path == '/api/dj/plan':
                if not DJ.available:
                    raise Unavailable('The DJ needs the optional packages in requirements-dj.txt.')
                task = DJ.plan_task(body.get('tracks'), body.get('brief'), pick_model(body))
                return self.respond(202, {'job_id': start_job(lambda emit, gate: task(emit, gate))})
            if self.path == '/api/dj/auto':
                model = pick_model(body)
                if not VIDEOS.configured:
                    raise Unavailable('YouTube Data API is not configured. Add YOUTUBE_API_KEY in Settings.')
                genre = (body.get('genre') or '').strip() if isinstance(body.get('genre'), str) else ''
                mood = (body.get('mood') or '').strip() if isinstance(body.get('mood'), str) else ''
                count = body.get('count', DEFAULT_TRACKS)
                exclude = body.get('exclude') or []
                append = body.get('append') is True
                mix = body.get('mix') is True
                if not genre or len(genre) > 100 or not mood or len(mood) > 100:
                    raise ValueError('Provide a genre and a mood (each under 100 characters).')
                if type(count) is not int or not MIN_TRACKS <= count <= MAX_TRACKS:
                    raise ValueError(f'Choose between {MIN_TRACKS} and {MAX_TRACKS} songs.')
                if not isinstance(exclude, list) or len(exclude) > 50:
                    raise ValueError('Invalid exclude list.')
                if mix:
                    if append:
                        raise ValueError('Queuing more tracks is only available in YouTube playlist mode.')
                    if not DJ.available:
                        raise Unavailable('Audio mixing needs the optional packages in requirements-dj.txt.')
                    if not LISTENER.youtube.enabled:
                        raise Unavailable('YouTube audio mixing is off. Set YOUTUBE_AUDIO_DOWNLOAD=1 in .env and install yt-dlp.')

                def auto_task(emit, gate):
                    playlist = AutoDJAgent(
                        model, VIDEOS, STORE, emit,
                        verify=lambda ids: gate.wait_many(ids, timeout=30),
                    ).run(genre, mood, count=count, exclude=exclude)
                    if mix:
                        return DJ.mix_auto_tracks(playlist, LISTENER.youtube, model, emit=emit)
                    return playlist if append else save_auto_set(ROOT, playlist)

                return self.respond(202, {'job_id': start_job(auto_task)})
            if self.path.startswith('/api/library/') and self.path.endswith('/offset'):
                artifact_id, offset = self.path.split('/')[3], body.get('offset')
                if not re.fullmatch(r'[a-f0-9]{24}', artifact_id) or type(offset) not in (int, float) or not -30 <= offset <= 30:
                    raise ValueError('Offset must be between -30 and 30 seconds.')
                saved = STORE.set_offset(artifact_id, offset)
                if saved is None:
                    return self.respond(404, {'error': 'That translation is not in your library.'})
                return self.respond(200, {'offset': saved})
            if self.path.startswith('/api/library/') and self.path.endswith('/delete'):
                artifact_id = self.path.split('/')[3]
                if not re.fullmatch(r'[a-f0-9]{24}', artifact_id):
                    raise ValueError('Invalid translation id.')
                if not STORE.delete(artifact_id):
                    return self.respond(404, {'error': 'That translation is not in your library.'})
                return self.respond(200, {'deleted': artifact_id})
            if self.path == '/api/explain':
                model = pick_model(body)
                artifact_id, line_id, lookup = body.get('artifact_id'), body.get('line_id'), body.get('lookup', False)
                if not isinstance(artifact_id, str) or not isinstance(line_id, str) or type(lookup) is not bool:
                    raise ValueError('Choose a saved translation line to explain.')
                artifact = STORE.get(artifact_id)
                if artifact is None or not any(l['id'] == line_id for l in artifact['lines']):
                    return self.respond(404, {'error': 'That line is not part of a saved translation.'})
                check_language(model, artifact['target'])  # explanations are written in the target language
                cached = STORE.get_explanation(explanation_key(artifact, line_id, model.name))
                if cached and not (lookup and not cached['used_wikipedia']):
                    return self.respond(200, {'explanation': cached})
                task = lambda emit, gate: Explainer(model, WIKI, STORE, emit).run(artifact, line_id, lookup)
                return self.respond(202, {'job_id': start_job(task)})
            if self.path == '/api/words':
                artifact_id = body.get('artifact_id')
                if not isinstance(artifact_id, str) or not re.fullmatch(r'[a-f0-9]{24}', artifact_id):
                    raise ValueError('Choose a saved translation.')
                artifact = STORE.get(artifact_id)
                if artifact is None:
                    return self.respond(404, {'error': 'That translation is not in your library.'})
                if artifact.get('words'):
                    return self.respond(200, {'words': artifact['words']})
                if artifact.get('timing') != 'timed':
                    raise ValueError('Word timing needs a translation with timed lines.')
                music = artifact.get('music') or {}
                if music.get('provider') not in ('local_audio', 'youtube'):
                    raise ValueError('Word timing listens to the linked recording; the Music app does not share its audio. '
                                     'Link a YouTube video or use your own audio file.')
                if not LISTENER.available:
                    return self.respond(503, {'error': 'On-device listening is not installed (requirements-audio.txt).'})
                if music.get('provider') == 'local_audio' and not UPLOADS.path(music.get('id', '')):
                    return self.respond(409, {'error': 'Choose this song’s audio file in the Song tab first, so it can be listened to.',
                                              'need_audio': True})
                if music.get('provider') == 'youtube' and not LISTENER.youtube.enabled:
                    raise ValueError('Listening to YouTube songs is off. Set YOUTUBE_AUDIO_DOWNLOAD=1 in .env, '
                                     'or link the translation to your own audio file.')
                return self.respond(202, {'job_id': start_job(timing_task(STORE, LISTENER, artifact))})
            if self.path == '/api/romanize':
                artifact_id = body.get('artifact_id')
                if not isinstance(artifact_id, str) or not re.fullmatch(r'[a-f0-9]{24}', artifact_id):
                    raise ValueError('Choose a saved translation to romanize.')
                artifact = STORE.get(artifact_id)
                if artifact is None:
                    return self.respond(404, {'error': 'That translation is not in your library.'})
                style = body.get('style', 'romanized')
                if style not in STYLES:
                    raise ValueError('Style must be "romanized" or "transliterated".')
                cached = (artifact.get('romanization') or {}).get(style)
                if cached:
                    return self.respond(200, {'romanization': cached})
                if not romanization_items(artifact):  # already all Latin script: nothing to do
                    return self.respond(200, {'romanization': {'original': {}, 'translation': {}, 'style': style}})
                model = pick_model(body)
                task = lambda emit, gate: Romanizer(model, STORE, emit).run(artifact, style)
                return self.respond(202, {'job_id': start_job(task)})
            if self.path == '/api/lyrics':
                track = validate_track(body.get('track'))
                candidates = LYRICS.search(track['title'], track['artist'])
                for candidate in candidates:
                    candidate.update(match_record(track, candidate))
                candidates.sort(key=lambda row: (not row['has_lyrics'], not row['compatible'], not row['has_timestamps'],
                                                 -row.get('line_count', 0)))
                return self.respond(200, {'results': candidates})
            if self.path == '/api/prepare':
                model = pick_model(body)
                record_id, target = body.get('record_id'), body.get('target')
                if record_id is not None and (type(record_id) is not int or record_id < 1):
                    raise ValueError('Select a valid lyric recording.')
                if not isinstance(target, str) or target not in LANGUAGES:
                    raise ValueError('Select a supported target language.')
                check_language(model, target)
                track = validate_track(body.get('track'))
                if record_id is None and not (LISTENER.available and UPLOADS.path(track['id'])):
                    raise ValueError('Transcribing without lyrics needs on-device transcription and the shared audio file.')
                allow_mismatch = body.get('allow_mismatch', False)
                if type(allow_mismatch) is not bool:
                    raise ValueError('Invalid mismatch confirmation.')
                task = lambda emit, gate: Agent(model, LocalLyrics(LYRICS, track, allow_mismatch), STORE, emit,
                                         listener=LISTENER).run(record_id, target)
                return self.respond(202, {'job_id': start_job(task)})
            if self.path == '/api/music/control':
                if not MUSIC.available:
                    return self.respond(503, {'error': 'Following the Music app needs macOS with the Music app.'})
                return self.respond(200, MUSIC.control(body.get('action'), body.get('position')))
            if self.path == '/api/music/translate':
                model = pick_model(body)
                if not MUSIC.available:
                    return self.respond(503, {'error': 'Following the Music app needs macOS with the Music app.'})
                target = body.get('target')
                if not isinstance(target, str) or target not in LANGUAGES:
                    raise ValueError('Choose a supported target language.')
                check_language(model, target)
                track = MUSIC.now()['track']
                if track is None:
                    raise MusicAppError('Nothing is playing in the Music app. Start the song there, then try again.')
                task = lambda emit, gate: Agent(model, LYRICS, STORE, emit).follow(target, track)
                return self.respond(202, {'job_id': start_job(task), 'track': track})
            if self.path == '/api/discover':
                model = pick_model(body)
                if not VIDEOS.configured:
                    return self.respond(503, {'error': 'YouTube search is not configured. Open Settings (top right) to add a free YouTube API key.'})
                # A used-up search quota no longer blocks discovery: the agent first looks on the
                # artist's official channel, which needs no search quota.
                target = body.get('target')
                if not isinstance(target, str) or target not in LANGUAGES:
                    raise ValueError('Choose a supported target language.')
                check_language(model, target)
                title, artist = body.get('title'), body.get('artist')
                for text in (title, artist):
                    if not isinstance(text, str) or not text.strip() or len(text) > 200:
                        raise ValueError('Enter a song title and artist, each under 200 characters.')
                title, artist = title.strip(), artist.strip()
                task = lambda emit, gate: Agent(model, LYRICS, STORE, emit, VIDEOS, LISTENER,
                                                verify=lambda ids: gate.wait_many(ids, min(VERIFY_SECONDS, 6 + 2.5 * len(ids)))).discover(title, artist, target)
                return self.respond(202, {'job_id': start_job(task)})
            self.respond(404, {'error': 'Not found.'})
        except Unavailable as exc:
            self.respond(503, {'error': str(exc)})
        except (ValueError, json.JSONDecodeError) as exc:
            self.respond(400, {'error': str(exc)})
        except ProviderError as exc:
            self.respond(502, {'error': str(exc)})
        except MusicAppError as exc:
            self.respond(409, {'error': str(exc)})


def _receive_audio(handler):
    """Raw audio body from the browser, only so the on-device transcriber can listen."""
    if not LISTENER.available:
        return handler.respond(503, {'error': 'On-device transcription is not installed.'})
    try:
        size = int(handler.headers.get('Content-Length', '0'))
        UPLOADS.save(handler.rfile, size, handler.headers.get('X-Audio-Sha256', ''))
        return handler.respond(200, {'stored': True})
    except ValueError as exc:
        handler.close_connection = True  # body may be partially unread
        return handler.respond(400, {'error': str(exc)})


Handler.receive_audio = _receive_audio


def _receive_dj_track(handler):
    """A song for the DJ: copied to a session-only temp folder, then analyzed in a job."""
    if not DJ.available:
        return handler.respond(503, {'error': 'The DJ needs the optional packages in requirements-dj.txt.'})
    try:
        size = int(handler.headers.get('Content-Length', '0'))
        sha = handler.headers.get('X-Audio-Sha256', '')
        DJ.receive(handler.rfile, size, sha, unquote(handler.headers.get('X-File-Name', 'audio')))
        return handler.respond(202, {'job_id': start_job(DJ.analyze_task(sha))})
    except ValueError as exc:
        handler.close_connection = True  # body may be partially unread
        return handler.respond(400, {'error': str(exc)})


Handler.receive_dj_track = _receive_dj_track


def main():
    port = int(os.getenv('PORT', '8765'))
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'Lyric Agent: http://127.0.0.1:{port}', flush=True)
    print(f'Azure configured: {MODEL.configured}. Local model {LOCAL.tag}: {LOCAL.configured}. '
          f'YouTube search configured: {VIDEOS.configured}. Music app following: {MUSIC.available}.', flush=True)
    print(f'On-device transcription: {LISTENER.available} ({LISTENER.model}). '
          f'YouTube audio for transcription: {LISTENER.youtube.enabled}. DJ: {DJ.available}.', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        POOL.shutdown(wait=False, cancel_futures=True)


if __name__ == '__main__':
    main()

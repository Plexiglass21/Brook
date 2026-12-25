"""Self-contained checks: python -m unittest discover -s tests -v"""
import importlib.util
import io
from pathlib import Path
import os
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

MODULE_FILE = Path(__file__).resolve().parents[1] / 'native' / 'host.py'
spec = importlib.util.spec_from_file_location('brook_host', MODULE_FILE)
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


class HostTests(unittest.TestCase):
    def setUp(self):
        host.CANCEL.clear()

    def test_cancel_stops_children_and_cleans_up(self):
        # A real process with a child, as yt-dlp does with FFmpeg.
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as out:
            beat = Path(d) / 'beat'
            child = f"import time\nwhile True:\n open({str(beat)!r},'a').write('x'); time.sleep(0.05)"
            parent = ("import subprocess,sys,time;"
                      f"subprocess.Popen([sys.executable,'-c',{child!r}]);"
                      "print('[download] 5.0% of x',flush=True);time.sleep(40)")
            replies = []
            def on_send(message):
                replies.append(message)
                if message.get('percent') == 5:
                    limit = time.time() + 10
                    while not beat.exists() and time.time() < limit:
                        time.sleep(0.05)
                    host.request_cancel()
            started = time.time()
            with patch.object(host, 'OUT_DIR', Path(out)), \
                 patch.object(host, 'send', side_effect=on_send), \
                 patch.object(host, 'ffmpeg_tools', return_value=('ffmpeg','ffprobe')), \
                 patch.object(host, 'base_cmd', return_value=[sys.executable,'-c',parent]):
                host.handle_download({'url':'https://example.com/a.m3u8','fileName':'Test','askWhere':False})
            self.assertLess(time.time() - started, 25)
            self.assertTrue(beat.exists())
            self.assertTrue(replies[-1].get('cancelled'))
            self.assertEqual(sum(x.get('type') == 'done' for x in replies), 1)
            self.assertEqual(os.listdir(out), [])
            size = beat.stat().st_size
            time.sleep(0.5)
            self.assertEqual(beat.stat().st_size, size, 'child process still running')

    def test_filename_sanitized(self):
        self.assertEqual(host.safe_filename('  Video: / <test>?  .mp4  '), 'Video test')
        self.assertEqual(host.safe_filename('../outside'), 'outside')  # No folder traversal
        self.assertEqual(host.safe_filename('CON'), '_CON')
        self.assertEqual(host.safe_filename(''), 'Video')
        self.assertEqual(host.safe_filename('Titolo % ok'), 'Titolo % ok')

    def test_unsupported_url_message(self):
        text = host.safe_error('ERROR: Unsupported URL: https://example.com/a')
        self.assertIn('non è supportata', text)
        self.assertNotIn('example.com', text)
        self.assertEqual(host.safe_error('Errore https://example.com/a'), 'Errore [URL rimossa]')

    def test_url_restrictions(self):
        self.assertTrue(host.valid_url('https://example.com/path/stream.m3u8'))
        self.assertFalse(host.valid_url('file:///etc/passwd'))
        self.assertFalse(host.valid_url('http://localhost:4000/foo'))
        self.assertFalse(host.valid_url('http://192.168.1.2/test'))

    def test_refusal_is_retried_once_as_browser(self):
        outcomes = [(1, 'ERROR: unable to download: HTTP Error 403: Forbidden', ''), (1, 'ERROR: HTTP Error 403: Forbidden', '')]
        for available, expected in ((True, 2), (False, 1)):
            commands, replies = [], []
            def fake(cmd):
                commands.append(cmd)
                return outcomes[len(commands) - 1]
            with tempfile.TemporaryDirectory() as d, \
                 patch.object(host, 'OUT_DIR', Path(d)), \
                 patch.object(host, 'send', side_effect=replies.append), \
                 patch.object(host, 'can_impersonate', return_value=available), \
                 patch.object(host, 'ffmpeg_tools', return_value=('ffmpeg','ffprobe')), \
                 patch.object(host, 'follow_download', side_effect=fake):
                host.handle_download({'url':'https://example.com/a.mp4','fileName':'Test','askWhere':False})
            self.assertEqual(len(commands), expected)
            self.assertNotIn('--impersonate', commands[0])
            self.assertFalse(replies[-1]['ok'])
            if available:
                self.assertLess(commands[1].index('--impersonate'), commands[1].index('--'))
            else:
                self.assertIn('curl-cffi', replies[-1]['message'])

    def test_probe_lists_every_video(self):
        page = 'https://example.com/page'
        data = {'_type':'playlist','title':'Pagina','entries':[
            {'title':'Uno','webpage_url':page,'formats':[{'url':'https://cdn.example.com/1.mp4','protocol':'https'}]},
            {'title':'Due','webpage_url':page + '#2','formats':[{'url':'https://cdn.example.com/x','manifest_url':'https://cdn.example.com/2','protocol':'m3u8_native'}]},
            {'title':'Tre','webpage_url':'https://player.example.org/3','formats':[]},
            {'title':'Protetto','webpage_url':page,'formats':[{'url':'https://cdn.example.com/4','has_drm':True}]},
            {'title':'Locale','webpage_url':page,'formats':[{'url':'http://192.168.1.1/5.mp4'}]}]}
        done = host.subprocess.CompletedProcess([], 0, host.json.dumps(data), '')
        replies = []
        with patch.object(host, 'send', side_effect=replies.append), patch.object(host, 'run_ytdlp', return_value=done):
            host.handle_probe({'url': page})
        self.assertEqual([(x['url'], x['kind']) for x in replies[0]['items']],
                         [('https://cdn.example.com/1.mp4','video'), ('https://cdn.example.com/2','hls'), ('https://player.example.org/3','page')])

    def test_probe_falls_back_to_frames(self):
        replies, asked = [], []
        def fake(url, referer, timeout):
            asked.append((url, referer))
            return ([{'url':url}], '') if 'player' in url else ([], 'niente')
        with patch.object(host, 'send', side_effect=replies.append), patch.object(host, 'probe_page', side_effect=fake):
            host.handle_probe({'url':'https://example.com/', 'frames':['http://127.0.0.1/x', 'https://player.example.org/1']})
        self.assertEqual(asked, [('https://example.com/', None), ('https://player.example.org/1', 'https://example.com/')])
        self.assertTrue(replies[0]['ok'])

    def test_failure_messages(self):
        self.assertIn('DRM', host.explain_failure('WARNING: x\nERROR: This video is DRM protected'))
        self.assertIn('accesso', host.explain_failure('ERROR: Sign in to confirm\nWARNING: later'))

    def test_unique_stem(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            (p / 'Film.mp4').write_bytes(b'x')
            self.assertEqual(host.unique_stem(p, 'Film'), 'Film (2)')
            (p / 'Film (2).webm').write_bytes(b'x')
            self.assertEqual(host.unique_stem(p, 'Film'), 'Film (3)')

    def test_cancel_chooser_does_not_download(self):
        responses = []
        with patch.object(host, 'send', side_effect=responses.append), \
             patch.object(host, 'ffmpeg_tools', return_value=('ffmpeg', 'ffprobe')), \
             patch.object(host, 'choose_folder', return_value=None), \
             patch.object(host.subprocess, 'Popen') as popen:
            host.handle_download({'url': 'https://example.com/stream.m3u8', 'askWhere': True, 'fileName': 'Test'})
        self.assertTrue(responses[-1]['cancelled'])
        popen.assert_not_called()

    def test_gui_download_uses_selected_directory_and_name(self):
        with tempfile.TemporaryDirectory() as d:
            responses = []
            class FakeProcess:
                stdout = io.StringIO('[download] 10.0% of x\n[download] 100.0% of x\n')
                def wait(self):
                    return 0
            recorded = []
            def fake_popen(args, **kwargs):
                recorded.append(args)
                work_dir = Path(args[args.index('--paths') + 1])
                (work_dir / 'Mio video % prova.mp4').write_bytes(b'fake-video')
                return FakeProcess()
            with patch.object(host, 'send', side_effect=responses.append), \
                 patch.object(host, 'choose_folder', return_value=Path(d)), \
                 patch.object(host, 'ffmpeg_tools', return_value=('ffmpeg','ffprobe')), \
                 patch.object(host, 'analyze_file', return_value=(True, True)), \
                 patch.object(host, 'convert_windows_mp4', side_effect=lambda src, *_: (src, '')), \
                 patch.object(host.subprocess, 'Popen', side_effect=fake_popen):
                host.handle_download({'url':'https://example.com/index.m3u8', 'referer':'https://example.com/player',
                                      'fileName':'Mio: video % prova.mp4', 'askWhere':True})
            args = recorded[0]
            self.assertEqual(Path(args[args.index('--paths')+1]).parent, Path(d))
            self.assertEqual(args[args.index('--output')+1], 'Mio video %% prova.%(ext)s')
            self.assertTrue((Path(d)/'Mio video % prova.mp4').exists())
            self.assertEqual(responses[-1]['ok'], True)
            self.assertTrue(any(x.get('percent') == 100 for x in responses))

    def test_without_chooser_uses_default_folder(self):
        with tempfile.TemporaryDirectory() as d:
            replies = []
            class FakeProcess:
                stdout = io.StringIO('')
                def wait(self):
                    return 0
            def fake_popen(args, **kwargs):
                work_dir = Path(args[args.index('--paths') + 1])
                (work_dir / 'Test.mp4').write_bytes(b'fake-video')
                return FakeProcess()
            with patch.object(host, 'OUT_DIR', Path(d)), \
                 patch.object(host, 'send', side_effect=replies.append), \
                 patch.object(host, 'choose_folder') as chooser, \
                 patch.object(host, 'ffmpeg_tools', return_value=('ffmpeg','ffprobe')), \
                 patch.object(host, 'analyze_file', return_value=(True, True)), \
                 patch.object(host, 'convert_windows_mp4', side_effect=lambda src, *_: (src, '')), \
                 patch.object(host.subprocess, 'Popen', side_effect=fake_popen):
                host.handle_download({'url':'https://example.com/video.mp4','fileName':'Test','askWhere':False})
            chooser.assert_not_called()
            self.assertTrue(replies[-1]['ok'])
            self.assertTrue((Path(d)/'Test.mp4').exists())


if __name__ == '__main__':
    unittest.main()

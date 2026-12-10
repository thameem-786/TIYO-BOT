"""Unit tests for TIYO's USB serial command contract (no board required)."""
import copy
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

import app as backend


class SerialCommandTests(unittest.TestCase):
    def setUp(self):
        self.client = backend.app.test_client()
        self.original_state = copy.deepcopy(backend.ROBOT_STATE)
        self.original_handle = backend.SERIAL_HANDLE
        self.original_enabled = backend.SERIAL_ENABLED
        self.handle = Mock()
        self.handle.is_open = True
        backend.SERIAL_HANDLE = self.handle
        backend.SERIAL_ENABLED = True

    def tearDown(self):
        backend.ROBOT_STATE.clear()
        backend.ROBOT_STATE.update(self.original_state)
        backend.SERIAL_HANDLE = self.original_handle
        backend.SERIAL_ENABLED = self.original_enabled

    def test_command_four_sets_love_and_writes_newline(self):
        response = self.client.post('/api/serial/write', json={'command': '4'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['emotion'], 'love')
        self.handle.write.assert_called_once_with(b'4\n')
        self.handle.flush.assert_called_once()

    def test_requested_command_map(self):
        expected = {'1': 'happy', '2': 'happy', '3': 'neutral', '4': 'love', '5': 'sad', '6': 'angry'}
        for command, emotion in expected.items():
            response = self.client.post('/api/serial/write', json={'command': command})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.get_json()['emotion'], emotion)


    def test_help_command_is_forwarded_without_changing_emotion(self):
        before = backend.ROBOT_STATE['emotion']
        response = self.client.post('/api/serial/write', json={'command': 'HELP'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['label'], 'Help')
        self.assertEqual(response.get_json()['emotion'], None)
        self.handle.write.assert_called_once_with(b'HELP\n')
        self.assertEqual(backend.ROBOT_STATE['emotion'], before)

    def test_reject_unknown_command(self):
        response = self.client.post('/api/serial/write', json={'command': '9'})
        self.assertEqual(response.status_code, 400)


if __name__ == '__main__':
    unittest.main(verbosity=2)

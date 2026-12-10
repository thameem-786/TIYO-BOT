"""Regression tests for the TIYO dashboard -> Flask -> ESP32 OLED ACK flow.

Run from backend after installing requirements:
    python -m unittest -v test_oled_sync
"""
import copy
import unittest

from app import app, ROBOT_STATE, DEVICE_STATUS, STATE_EPOCH


class OLEDSyncTests(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()
        self.original_state = copy.deepcopy(ROBOT_STATE)
        self.original_device = copy.deepcopy(DEVICE_STATUS)
        DEVICE_STATUS.update({
            'connected': False, 'ip': None, 'rssi': None, 'last_seen': 0,
            'applied_revision': 0, 'last_applied_at': 0,
        })

    def tearDown(self):
        ROBOT_STATE.clear()
        ROBOT_STATE.update(self.original_state)
        DEVICE_STATUS.clear()
        DEVICE_STATUS.update(self.original_device)

    def post_test_state(self):
        response = self.client.post('/api/robot/state', json={
            'emotion': 'angry',
            'face_style': 'pixelBot',
            'theme': 'retro-pixel',
            'animation': 'idle',
            'emotion_mode': 'auto',
            'brightness': 90,
            'enabled': True,
            'gaze': 'center',
            'emotion_source': 'camera',
            'camera_confidence': 0.88,
        })
        self.assertEqual(response.status_code, 200)
        return response.get_json()

    def test_oled_is_pending_until_device_reports_drawn_revision(self):
        command = self.post_test_state()
        revision = command['revision']
        self.assertTrue(command['sync_pending'])

        # First poll returns the server epoch and state; no ACK is accepted yet.
        first_poll = self.client.get('/api/robot/state', headers={
            'X-TIYO-Device': 'ESP32',
            'X-TIYO-Applied-Revision': '0',
            'X-TIYO-Applied-Epoch': '',
        }).get_json()
        self.assertEqual(first_poll['revision'], revision)
        self.assertTrue(first_poll['sync_pending'])

        # Second poll carries the epoch/revision that firmware saved after drawExpression().
        ack_poll = self.client.get('/api/robot/state', headers={
            'X-TIYO-Device': 'ESP32',
            'X-TIYO-Applied-Revision': str(revision),
            'X-TIYO-Applied-Epoch': first_poll['epoch'],
        }).get_json()
        self.assertEqual(ack_poll['device_applied_revision'], revision)
        self.assertFalse(ack_poll['sync_pending'])

        status = self.client.get('/api/robot/status').get_json()
        self.assertTrue(status['esp32']['connected'])
        self.assertFalse(status['oled']['sync_pending'])

    def test_old_server_epoch_cannot_acknowledge_new_server_state(self):
        command = self.post_test_state()
        response = self.client.get('/api/robot/state', headers={
            'X-TIYO-Device': 'ESP32',
            'X-TIYO-Applied-Revision': '9999',
            'X-TIYO-Applied-Epoch': 'old-server-session',
        }).get_json()
        self.assertEqual(response['device_applied_revision'], 0)
        self.assertTrue(response['sync_pending'])
        self.assertNotEqual(response['epoch'], 'old-server-session')

    def test_reposting_identical_state_does_not_create_extra_revision(self):
        first = self.post_test_state()
        second = self.post_test_state()
        self.assertEqual(first['revision'], second['revision'])


if __name__ == '__main__':
    unittest.main(verbosity=2)

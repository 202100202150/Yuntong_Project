"""Temporal continuity never invents real observations or unbounded display age."""
import math
import os
import unittest
from unittest.mock import patch

from drone_tracking import DronePositionTracker


def target(x=0.0):
    return {
        'id': 'stereo:track-1:track-1', 'label': 'drone',
        'camera1Id': 'track-1', 'camera2Id': 'track-1',
        'x': x, 'y': 1.0, 'z': 5.0,
        'rangeMeters': math.hypot(x, 1.0, 5.0),
        'azimuthDeg': math.degrees(math.atan2(x, 5.0)),
        'elevationDeg': math.degrees(math.atan2(1.0, math.hypot(x, 5.0))),
        'quality': 'calibrated', 'reprojectionErrorPx': 1.0,
        'frameSkewMs': 0.0,
    }


class DelayedConfirmationTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(os.environ, {'CAMERA_HOLD_SECONDS': '0.45'})
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def test_delayed_but_fresh_observations_accumulate_confirmation(self):
        for interval, latency in ((0.20, 0.30), (0.40, 0.10), (0.24, 0.24)):
            with self.subTest(interval=interval, latency=latency):
                tracker = DronePositionTracker()
                identities = []
                for n in range(10):
                    sample_at = 100.0 + n * interval
                    result = tracker.update([target(n * 0.01)], sample_at, sample_at + latency)
                    if n == 0:
                        self.assertEqual(result, [])
                    else:
                        self.assertEqual(len(result), 1)
                        identities.append(result[0]['id'])
                        # A successful association updates to this observation,
                        # not to an interpolated/predicted timestamp.
                        observed = next(iter(tracker._tracks.values()))
                        self.assertEqual(observed.observed_at, sample_at)
                        self.assertEqual(observed.hits, n + 1)
                self.assertEqual(len(set(identities)), 1)

    def test_normal_rate_still_requires_two_real_samples(self):
        tracker = DronePositionTracker()
        self.assertEqual(tracker.update([target()], 100.0, 100.10), [])
        result = tracker.update([target(0.01)], 100.08, 100.18)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]['trackingState'], 'measured')

    def test_service_polling_between_delayed_results_preserves_confirmation(self):
        for interval, latency in ((0.20, 0.30), (0.40, 0.10), (0.24, 0.24)):
            with self.subTest(interval=interval, latency=latency):
                tracker = DronePositionTracker()
                latest_sample = -math.inf
                received_count = 0
                shown_on_arrival = 0
                identities = set()
                for tick in range(100):
                    now = 100.0 + tick * 0.08
                    changed = False
                    while (received_count < 10 and
                           100.0 + received_count * interval + latency <= now + 1e-8):
                        latest_sample = 100.0 + received_count * interval
                        received_count += 1
                        changed = True
                    result = tracker.update([target()] if received_count else [], latest_sample, now)
                    if changed:
                        self.assertEqual(len(result), int(received_count >= 2))
                        shown_on_arrival += bool(result)
                        observed = next(iter(tracker._tracks.values()))
                        self.assertEqual(observed.hits, received_count)
                        self.assertEqual(observed.observed_at, latest_sample)
                    if result:
                        self.assertLessEqual(now - latest_sample, max(tracker.HOLD_SECONDS, tracker.PREDICTION_SECONDS) + 1e-8)
                        identities.add(result[0]['id'])
                self.assertEqual(received_count, 10)
                self.assertEqual(shown_on_arrival, 9)
                self.assertEqual(len(identities), 1)
                self.assertEqual(tracker._tracks, {})

    def test_hidden_memory_can_only_confirm_with_a_new_fresh_capture(self):
        tracker = DronePositionTracker()
        tracker.update([target()], 100.0, 100.1)
        previous, = tracker.update([target()], 100.2, 100.3)
        # A confirmed target may hold through the bounded continuity window,
        # but old/duplicate/future input cannot refresh its real observation.
        for sample_at, now in ((100.2, 100.66), (100.1, 100.67), (101.0, 100.68)):
            shown, = tracker.update([target()], sample_at, now)
            self.assertEqual(shown['trackingState'], 'held')
            track = next(iter(tracker._tracks.values()))
            self.assertEqual(track.hits, 2)
            self.assertEqual(track.observed_at, 100.2)
        # This real successor was captured within .45s and itself is <.45s old.
        current, = tracker.update([target()], 100.6, 100.7)
        self.assertEqual(current['id'], previous['id'])
        self.assertEqual(next(iter(tracker._tracks.values())).hits, 3)
        shown, = tracker.update([target()], 100.6, 101.06)
        self.assertNotEqual(shown['trackingState'], 'measured')
        self.assertEqual(tracker.update([target()], 100.6, 101.51), [])
        self.assertEqual(tracker.update([target()], 100.6, 102.41), [])
        self.assertEqual(tracker._tracks, {})

    def test_new_observation_after_long_capture_gap_needs_confirmation_again(self):
        tracker = DronePositionTracker()
        tracker.update([target()], 100.0, 100.1)
        previous, = tracker.update([target()], 100.2, 100.3)
        self.assertEqual(tracker.update([target()], 101.50, 101.60), [])
        current, = tracker.update([target()], 101.70, 101.80)
        self.assertNotEqual(current['id'], previous['id'])

    def test_duplicates_old_and_future_samples_never_add_hits_or_refresh_age(self):
        tracker = DronePositionTracker()
        tracker.update([target()], 100.0, 100.10)
        tracker.update([target()], 100.2, 100.30)
        track = next(iter(tracker._tracks.values()))
        for sample_at, now in ((100.2, 100.31), (100.1, 100.32), (100.9, 100.33)):
            tracker.update([target(2.0)], sample_at, now)
            self.assertEqual(track.hits, 2)
            self.assertEqual(track.observed_at, 100.2)
            self.assertEqual(track.observed[0], 0.0)
        self.assertEqual(tracker.update([target()], 100.2, 100.66)[0]['trackingState'], 'held')
        self.assertEqual(tracker.update([target()], 100.1, 100.67)[0]['trackingState'], 'held')
        self.assertEqual(track.hits, 2)
        self.assertEqual(tracker.update([target()], 100.2, 101.11), [])
        self.assertEqual(tracker.update([target()], 100.2, 102.01), [])
        self.assertEqual(tracker._tracks, {})

    def test_confirmed_hold_stops_at_the_bounded_continuity_deadline(self):
        tracker = DronePositionTracker()
        tracker.update([target()], 100.0, 100.3)
        result = tracker.update([target()], 100.2, 100.5)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]['trackingState'], 'held')
        self.assertEqual(tracker.update([], 100.3, 100.64)[0]['id'], result[0]['id'])
        self.assertEqual(tracker.update([], 100.4, 100.66)[0]['trackingState'], 'held')
        self.assertEqual(tracker.update([], 100.4, 101.01), [])

    def test_already_stale_measurement_cannot_create_or_resurrect_a_track(self):
        tracker = DronePositionTracker()
        self.assertEqual(tracker.update([target()], 100.0, 100.61), [])
        self.assertEqual(tracker._tracks, {})
        tracker.update([target()], 100.5, 100.6)
        tracker.update([target()], 100.7, 100.8)
        track = next(iter(tracker._tracks.values()))
        tracker.update([target(2.)], 100.8, 101.41)
        self.assertEqual(track.observed_at, 100.7)
        self.assertEqual(track.hits, 2)
        self.assertEqual(tracker.update([], 100.8, 101.51), [])
        self.assertEqual(tracker.update([target()], 102.0, 102.1), [])
        self.assertTrue(any(item.hits == 1 for item in tracker._tracks.values()))

    def test_a_same_id_jump_is_not_reclassified_as_a_new_confirmed_target(self):
        tracker = DronePositionTracker()
        tracker.update([target()], 100.0, 100.1)
        tracker.update([target()], 100.2, 100.3)
        previous = next(iter(tracker._tracks.values()))
        result = tracker.update([target(30.0)], 100.3, 100.4)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]['trackingState'], 'held')
        self.assertEqual(previous.hits, 2)
        self.assertEqual(previous.observed_at, 100.2)
        self.assertAlmostEqual(result[0]['x'], 0.0)


class ContinuityWindowTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(os.environ, {'CAMERA_HOLD_SECONDS': '0.45'})
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def test_two_hits_remain_visible_until_the_third_delayed_real_sample(self):
        tracker = DronePositionTracker()
        self.assertEqual(tracker.update([target()], 100., 100.35), [])
        second, = tracker.update([target(.08)], 100.4, 100.75)
        track = next(iter(tracker._tracks.values()))
        for now in (100.83, 100.91, 100.99, 101.07, 101.14):
            held, = tracker.update([], -math.inf, now)
            self.assertEqual(held['id'], second['id'])
            self.assertEqual(held['trackingState'], 'held')
            self.assertEqual(track.hits, 2)
            self.assertEqual(track.observed_at, 100.4)
        third, = tracker.update([target(.16)], 100.8, 101.15)
        self.assertEqual(third['id'], second['id'])
        self.assertEqual(track.hits, 3)

    def test_every_poll_is_visible_with_400ms_samples_and_350ms_latency(self):
        tracker = DronePositionTracker()
        latest = -math.inf
        received = 0
        shown = []
        for tick in range(101):
            now = 100. + tick * .08
            while received < 20 and 100. + received * .4 + .35 <= now + 1e-8:
                latest = 100. + received * .4
                received += 1
            out = tracker.update([target((latest - 100.) * .2)] if received else [], latest, now)
            if received >= 2:
                self.assertEqual(len(out), 1, (tick, now, latest))
                shown.append(out[0])
        self.assertTrue(shown)
        self.assertEqual({row['id'] for row in shown}, {'drone1'})
        self.assertTrue(any(row['trackingState'] == 'held' for row in shown))

    def test_excess_motion_uncertainty_freezes_last_display_instead_of_erasing_or_rewinding(self):
        tracker = DronePositionTracker()
        for index in range(3):
            tracker.update([target(index * .08)], 100. + index * .4, 100.35 + index * .4)
        track = next(iter(tracker._tracks.values()))
        history = []
        for index in range(12):
            now = 101.15 + index * .04
            shown, = tracker.update([], -math.inf, now)
            self.assertEqual(track.observed_at, 100.8)
            self.assertEqual(track.hits, 3)
            history.append(shown)
        transitions = [(left, right) for left, right in zip(history, history[1:])
                       if left['trackingState'] == 'predicted' and right['trackingState'] == 'held']
        self.assertTrue(transitions, 'The natural sparse/late sequence must reach its uncertainty guard')
        for before, after in transitions:
            self.assertEqual(before['displayPosition'], after['displayPosition'])
            self.assertGreater(after['measurementAgeMs'], before['measurementAgeMs'])
        self.assertEqual(tracker.update([], -math.inf, 101.6001), [])

    def test_uniform_motion_has_one_display_time_basis_across_real_and_predicted_updates(self):
        tracker = DronePositionTracker()
        next_capture = 0
        latest = -math.inf
        seen = []
        for tick in range(61):
            now = 100. + tick * .08
            while 100. + next_capture * .24 + .1 <= now + 1e-8:
                latest = 100. + next_capture * .24
                next_capture += 1
            out = tracker.update([target(.8 * (latest - 100.))] if next_capture else [], latest, now)
            if out and now >= 101.2:
                seen.append(out[0])
                if out[0]['trackingState'] == 'measured':
                    observed = next(iter(tracker._tracks.values()))
                    self.assertAlmostEqual(out[0]['x'], observed.position[0], places=3)
        self.assertIn('measured', {row['trackingState'] for row in seen})
        self.assertIn('predicted', {row['trackingState'] for row in seen})
        for before, after in zip(seen, seen[1:]):
            self.assertGreaterEqual(after['displayPosition']['x'] - before['displayPosition']['x'], -.001)

    def test_missing_samples_and_reacquisition_do_not_turn_prediction_into_observations(self):
        tracker = DronePositionTracker()
        for index in range(12):
            tracker.update([target(index * .08 * .8)], 100. + index * .08, 100.10 + index * .08)
        track = next(iter(tracker._tracks.values()))
        hits, observed_at = track.hits, track.observed_at
        position, velocity, covariance = track.position.copy(), track.velocity.copy(), track.covariance.copy()
        previous = None
        for offset in (.2, .28, .36, .44, .52):
            shown, = tracker.update([], -math.inf, observed_at + offset)
            self.assertEqual(shown['trackingState'], 'predicted')
            self.assertEqual(track.hits, hits)
            self.assertEqual(track.observed_at, observed_at)
            self.assertTrue((track.position == position).all())
            self.assertTrue((track.velocity == velocity).all())
            self.assertTrue((track.covariance == covariance).all())
            previous = shown
        new_sample = observed_at + .48
        current, = tracker.update([target((new_sample - 100.) * .8)], new_sample, observed_at + .6)
        self.assertEqual(current['trackingState'], 'measured')
        self.assertEqual(current['id'], previous['id'])
        self.assertGreaterEqual(current['displayPosition']['x'], previous['displayPosition']['x'] - .001)
        self.assertEqual(track.hits, hits + 1)

    def test_rejected_jump_cannot_extend_the_display_or_reseed_a_confirmed_identity(self):
        tracker = DronePositionTracker()
        for index in range(8):
            tracker.update([target(index * .02)], 100. + index * .1, 100.1 + index * .1)
        track = next(iter(tracker._tracks.values()))
        hits, observed_at = track.hits, track.observed_at
        for index in range(1, 9):
            sample = observed_at + index * .08
            tracker.update([target(30.)], sample, sample + .05)
            self.assertEqual(track.hits, hits)
            self.assertEqual(track.observed_at, observed_at)
        self.assertEqual(tracker.update([], -math.inf, observed_at + .8001), [])
        self.assertEqual(len(tracker._tracks), 1)

    def test_zero_hold_disables_compensation_and_missing_sample_output(self):
        with patch.dict(os.environ, {'CAMERA_HOLD_SECONDS': '0'}):
            tracker = DronePositionTracker()
            for index in range(4):
                result = tracker.update([target(index * .05)], 100. + index * .1, 100.05 + index * .1)
            real, = result
            self.assertEqual(real['trackingState'], 'measured')
            self.assertFalse(real['displayCompensated'])
            self.assertEqual(real['displayPosition'], {axis: real[axis] for axis in 'xyz'})
            self.assertEqual(tracker.update([], -math.inf, 100.4), [])


class ProductionContinuityTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(os.environ, {'CAMERA_HOLD_SECONDS': '1.2'})
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def test_unconfigured_runtime_default_matches_the_1200ms_production_window(self):
        with patch.dict(os.environ):
            os.environ.pop('CAMERA_HOLD_SECONDS', None)
            tracker = DronePositionTracker()
        self.assertEqual(tracker.HOLD_SECONDS, 1.2)
        self.assertEqual(tracker.PREDICTION_SECONDS, .8)

    def test_one_second_real_samples_with_170ms_latency_have_no_confirmed_poll_gaps(self):
        tracker = DronePositionTracker()
        latest = -math.inf
        received = 0
        identities = set()
        confirmed_polls = 0
        for tick in range(101):
            now = 100. + tick * .08
            while received < 8 and 100. + received + .17 <= now + 1e-8:
                latest = 100. + received
                received += 1
            result = tracker.update([target((latest - 100.) * .05)] if received else [], latest, now)
            if received >= 2:
                self.assertEqual(len(result), 1, (tick, now, latest))
                self.assertLessEqual(result[0]['measurementAgeMs'], 1200)
                identities.add(result[0]['id'])
                confirmed_polls += 1
        self.assertGreater(confirmed_polls, 70)
        self.assertEqual(identities, {'drone1'})

    def test_two_hit_track_holds_continuously_while_third_one_second_sample_is_in_flight(self):
        tracker = DronePositionTracker()
        self.assertEqual(tracker.update([target()], 100., 100.17), [])
        second, = tracker.update([target(.05)], 101., 101.17)
        track = next(iter(tracker._tracks.values()))
        previous_age = second['measurementAgeMs']
        for offset in (.25, .41, .57, .73, .89, 1.05, 1.16):
            held, = tracker.update([], -math.inf, 101. + offset)
            self.assertEqual(held['id'], second['id'])
            self.assertEqual(held['trackingState'], 'held')
            self.assertEqual(held['displayPosition'], second['displayPosition'])
            self.assertGreater(held['measurementAgeMs'], previous_age)
            previous_age = held['measurementAgeMs']
            self.assertEqual(track.hits, 2)
            self.assertEqual(track.observed_at, 101.)
        third, = tracker.update([target(.1)], 102., 102.17)
        self.assertEqual(third['id'], second['id'])
        self.assertEqual(track.hits, 3)

    def test_prediction_freezes_after_800ms_and_expires_after_1200ms_without_renewing_real_age(self):
        tracker = DronePositionTracker()
        for index in range(12):
            tracker.update([target(index * .08 * .3)], 100. + index * .08, 100.1 + index * .08)
        track = next(iter(tracker._tracks.values()))
        observed_at, hits = track.observed_at, track.hits
        observed_position = track.position.copy()
        observed_velocity = track.velocity.copy()
        observed_covariance = track.covariance.copy()
        shown = None
        for offset in (.2, .28, .36, .44, .52, .6, .68, .76, .79):
            shown, = tracker.update([], -math.inf, observed_at + offset)
        frozen = shown['displayPosition']
        previous_age = shown['measurementAgeMs']
        for offset in (.81, .89, .97, 1.05, 1.13, 1.199):
            held, = tracker.update([], -math.inf, observed_at + offset)
            self.assertEqual(held['trackingState'], 'held')
            self.assertFalse(held['displayCompensated'])
            self.assertEqual(held['displayPosition'], frozen)
            self.assertGreater(held['measurementAgeMs'], previous_age)
            previous_age = held['measurementAgeMs']
            self.assertEqual(track.observed_at, observed_at)
            self.assertEqual(track.hits, hits)
            self.assertTrue((track.position == observed_position).all())
            self.assertTrue((track.velocity == observed_velocity).all())
            self.assertTrue((track.covariance == observed_covariance).all())
        self.assertEqual(tracker.update([], -math.inf, observed_at + 1.201), [])

    def test_real_uniform_motion_recovers_from_a_984ms_gap_without_a_display_time_rewind(self):
        tracker = DronePositionTracker()
        for index in range(20):
            tracker.update([target(index * .08 * .3)], 100. + index * .08, 100.1 + index * .08)
        track = next(iter(tracker._tracks.values()))
        observed_at = track.observed_at
        previous = None
        for offset in (.24, .4, .56, .72, .88, 1.04, 1.12):
            previous, = tracker.update([], -math.inf, observed_at + offset)
        self.assertEqual(previous['trackingState'], 'held')
        new_sample = observed_at + .984
        recovered, = tracker.update([target((new_sample - 100.) * .3)], new_sample, new_sample + .17)
        self.assertEqual(recovered['trackingState'], 'measured')
        self.assertEqual(recovered['id'], previous['id'])
        self.assertGreaterEqual(recovered['displayPosition']['x'], previous['displayPosition']['x'] - .001)
        self.assertAlmostEqual(recovered['x'], track.position[0], places=3)
        self.assertAlmostEqual(track.observed_at, new_sample)


class DisplaySmoothingTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(os.environ, {'CAMERA_HOLD_SECONDS': '1.2'})
        self.environment.start()
        self.addCleanup(self.environment.stop)

    @staticmethod
    def stationary_tracker():
        tracker = DronePositionTracker()
        for index in range(10):
            tracker.update([target()], 100. + index * .1, 100.1 + index * .1)
        return tracker, next(iter(tracker._tracks.values()))

    def test_a_one_metre_real_correction_after_hold_blends_over_one_poll_without_changing_raw_xyz(self):
        tracker, track = self.stationary_tracker()
        for now in (101.1, 101.2, 101.3, 101.4, 101.5, 101.6, 101.7, 101.8, 101.9):
            before, = tracker.update([], -math.inf, now)
        self.assertEqual(before['trackingState'], 'held')
        self.assertEqual(before['displayPosition']['x'], 0.)
        recovered, = tracker.update([target(1.)], 101.88, 101.98)
        candidate_step = float(track.display_position[0])
        render_step = recovered['displayPosition']['x'] - before['displayPosition']['x']
        self.assertEqual(recovered['trackingState'], 'measured')
        self.assertGreater(candidate_step, .9)
        self.assertGreater(render_step, 0.)
        self.assertLess(render_step, candidate_step * .5)
        self.assertAlmostEqual(recovered['x'], track.position[0], places=3)
        self.assertNotAlmostEqual(recovered['x'], recovered['displayPosition']['x'], places=2)
        self.assertEqual(track.hits, 11)
        self.assertEqual(track.observed_at, 101.88)

    def test_display_only_static_correction_converges_without_overshoot_or_measurement_mutation(self):
        tracker, track = self.stationary_tracker()
        # Isolate display response to an accepted, stationary filter correction;
        # the underlying estimator and its uncertainty are not being tested here.
        track.position[0] = 1.
        track.observed[0] = 1.
        position, velocity, covariance = track.position.copy(), track.velocity.copy(), track.covariance.copy()
        hits = track.hits
        values = []
        for index in range(1, 11):
            now = 101. + index * .08
            track.observed_at = now - .1
            output = tracker._display(1, track, track.observed_at, now)
            values.append(output['displayPosition']['x'])
            self.assertEqual(output['x'], 1.)
            self.assertEqual(track.hits, hits)
            self.assertEqual(track.observed_at, now - .1)
            self.assertTrue((track.position == position).all())
            self.assertTrue((track.velocity == velocity).all())
            self.assertTrue((track.covariance == covariance).all())
        self.assertTrue(all(0. < value <= 1. for value in values))
        self.assertTrue(all(right >= left for left, right in zip(values, values[1:])))
        self.assertGreater(values[4], .94)  # >=94% of a stationary step in 400ms.
        self.assertGreater(values[-1], .996)

    def test_uniform_motion_display_stays_monotone_with_bounded_presentation_lag(self):
        tracker = DronePositionTracker()
        next_capture = 0
        latest = -math.inf
        previous_x = None
        lags = []
        for tick in range(81):
            now = 100. + tick * .08
            while 100. + next_capture * .24 + .1 <= now + 1e-8:
                latest = 100. + next_capture * .24
                next_capture += 1
            out = tracker.update([target(.8 * (latest - 100.))] if next_capture else [], latest, now)
            if out and now >= 101.6:
                x = out[0]['displayPosition']['x']
                if previous_x is not None:
                    self.assertGreaterEqual(x, previous_x - .001)
                previous_x = x
                lags.append((.8 * (now - 100.) - x) / .8)
        self.assertTrue(lags)
        self.assertGreaterEqual(min(lags), -.002)
        self.assertLess(max(lags), .17)

    def test_same_or_backward_display_clock_cannot_advance_the_presentation_filter(self):
        tracker, track = self.stationary_tracker()
        track.position[0] = 1.
        before = track.render_position.copy()
        clock = track.render_updated_at
        for now in (clock, clock - .01):
            shown = tracker._display(1, track, track.observed_at, now)
            self.assertEqual(shown['displayPosition']['x'], float(before[0]))
            self.assertTrue((track.render_position == before).all())
            self.assertEqual(track.render_updated_at, clock)


if __name__ == '__main__':
    unittest.main()

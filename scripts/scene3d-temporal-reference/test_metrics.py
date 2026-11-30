import math
import unittest

import numpy as np

from metrics import cut_error, ghost_error, image_error


def frame(luma, depth=None):
    return np.array([luma], np.uint8), None if depth is None else np.array([depth], np.float32)


class TemporalMetricsTest(unittest.TestCase):
    def test_matching_motion_has_no_shimmer(self):
        reference = {0: frame([20, 90, 90]), 1: frame([20, 20, 90])}
        self.assertEqual(image_error(reference, reference)["edgeTemporalRms"], 0)
        flicker = {**reference, 1: frame([25, 25, 95])}
        self.assertEqual(image_error(flicker, reference)["edgeTemporalRms"], 5)

    def test_depth_and_luma_isolate_revealed_pixels(self):
        reference = {0: frame([20, 190, 50, 90], [1, 1, 2, 2]), 1: frame([120, 90, 160, 20], [2, 2, 2, 1])}
        trailing = {**reference, 1: frame([95, 115, 50, 90])}
        self.assertEqual(ghost_error(trailing, reference, skip=1), {"oldLumaPercent": 25, "pixels": 2})
        self.assertEqual(ghost_error(reference, reference, skip=1)["oldLumaPercent"], 0)

    def test_cut_measures_old_shot_blend(self):
        reference = {0: frame([10, 200]), 1: frame([110, 100])}
        mixed = {**reference, 1: frame([30, 180])}
        self.assertAlmostEqual(cut_error(mixed, reference)[0]["oldShotPercent"], 80)
        self.assertEqual(cut_error(reference, reference)[0]["oldShotPercent"], 0)

    def test_pan_tracks_the_revealed_surface_back_to_the_old_view(self):
        reference = {0: frame([216, 32, 216, 216], [2, 1, 2, 2]), 1: frame([216, 216, 216, 216], [2, 2, 2, 2])}
        trailing = {**reference, 1: frame([170, 216, 216, 216])}
        one_pixel = 2 * math.tan(math.radians(27)) / 540
        result = ghost_error(trailing, reference, skip=1, camera_offsets={0: 0, 1: one_pixel})
        self.assertEqual(result, {"oldLumaPercent": 25, "pixels": 1})


if __name__ == "__main__":
    unittest.main()

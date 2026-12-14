"""Release gate for the complete v1.4 refinement competition-tick timings.

Use raw, untrimmed samples, including the first competition tick and all
retries. Timing is independent of the cross-architecture state parity check.
"""
import argparse
import json
import math
from pathlib import Path

MEAN_LIMIT_MS = 1.50
P95_LIMIT_MS = 3.00
COURSES = ('hill', 'step', 'grip', 'offset', 'mixed')
LABS = ('lab-flat', 'lab-hill', 'lab-contact-step', 'lab-endurance')
EXPECTED = {( 'reference', course, None) for course in ('practice-01', *COURSES, *LABS)}
EXPECTED |= {('rover', course, seed) for course in COURSES for seed in (1, 20261214, 4294967295)}
EXPECTED |= {(f'constant-{factor}', course, None) for factor in (0.5, 1) for course in ('practice-01', 'lab-flat', 'step', 'mixed')}


def index_cases(rows, name):
    if not isinstance(rows, list):
        raise ValueError(f'{name}: missing case list')
    result = {}
    for row in rows:
        key = (row['label'], row['course'], row.get('seed'))
        if key in result:
            raise ValueError(f'{name}: duplicate case {key}')
        result[key] = row
    if set(result) != EXPECTED:
        raise ValueError(f'{name}: unexpected or missing cases: {set(result) ^ EXPECTED}')
    return result


def measure(data, name):
    if data.get('engineVariant') != 'deterministic-simd128':
        raise ValueError(f'{name}: not the SIMD engine')
    rows = index_cases(data.get('rows'), f'{name} energy')
    timings = index_cases(data.get('timings'), f'{name} timing')
    failures = []
    for key in sorted(EXPECTED, key=lambda x: (x[0], x[1], x[2] or -1)):
        count = rows[key]['result']['ticks']
        samples = timings[key]['samplesMs']
        if type(count) is not int or count <= 0 or not isinstance(samples, list) or len(samples) != count:
            raise ValueError(f'{name} {key}: invalid sample count, expected {count}')
        if any(type(t) not in (float, int) or not math.isfinite(t) or t < 0 for t in samples):
            raise ValueError(f'{name} {key}: invalid sample')
        mean = math.fsum(samples) / count
        p95 = sorted(samples)[math.ceil(0.95 * count) - 1]
        passed = mean <= MEAN_LIMIT_MS and p95 <= P95_LIMIT_MS
        print(f'PERFORMANCE {name} {key}: n={count} mean={mean:.6f} ms p95={p95:.6f} ms {"PASS" if passed else "FAIL"}')
        if not passed:
            failures.append((key, mean, p95))
    print(f'PERFORMANCE {name}: {len(EXPECTED)-len(failures)}/{len(EXPECTED)} passed')
    return failures


def self_test():
    import contextlib
    import copy
    import io
    # Synthetic boundary fixtures exercise the gate; not benchmark evidence.
    fixture = {'engineVariant': 'deterministic-simd128', 'rows': [], 'timings': []}
    for label, course, seed in sorted(EXPECTED, key=str):
        key = {'label': label, 'course': course, 'seed': seed}
        fixture['rows'].append({**key, 'result': {'ticks': 20}})
        fixture['timings'].append({**key, 'samplesMs': [0.5] * 18 + [3.0, 3.0]})
    assert len(EXPECTED) == 33
    with contextlib.redirect_stdout(io.StringIO()):
        assert not measure(fixture, 'boundary')
        bad = copy.deepcopy(fixture)
        bad['timings'][0]['samplesMs'] = [1.50001] * 20
        assert len(measure(bad, 'mean')) == 1
        bad['timings'][0]['samplesMs'] = [0.5] * 18 + [3.00001, 3.00001]
        assert len(measure(bad, 'p95')) == 1
        for corrupt in ('missing', 'duplicate', 'truncated', 'nan', 'scalar'):
            bad = copy.deepcopy(fixture)
            if corrupt == 'missing': bad['timings'].pop()
            if corrupt == 'duplicate': bad['timings'][-1] = bad['timings'][0]
            if corrupt == 'truncated': bad['timings'][0]['samplesMs'].pop()
            if corrupt == 'nan': bad['timings'][0]['samplesMs'][0] = float('nan')
            if corrupt == 'scalar': bad['engineVariant'] = 'scalar'
            try:
                measure(bad, corrupt)
            except ValueError:
                pass
            else:
                raise AssertionError(f'Accepted {corrupt} fixture')
    print('performance gate self-test: 8/8 passed')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('artifact_root', nargs='?', type=Path)
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        self_test()
        if args.artifact_root is None:
            return
    if args.artifact_root is None:
        parser.error('artifact_root is required unless --self-test is used')
    failed = 0
    for arch in ('ubuntu-24.04', 'ubuntu-24.04-arm'):
        p = args.artifact_root / f'energy-{arch}-simd' / 'energy-refinement.json'
        failed += len(measure(json.loads(p.read_text()), arch))
    if failed:
        raise SystemExit(f'{failed} complete-course SIMD performance cases exceed 1.50 ms mean or 3.00 ms P95')


if __name__ == '__main__':
    main()

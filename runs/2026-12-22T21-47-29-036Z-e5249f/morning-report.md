# Good morning. 73 fixes are ready for review; nothing was merged.

**mathjs, 23 December 2026, 3:17 to 10:17 AM IST.** No input during the run.

73 issues queued, 73 fixed, 73 passed the tests, lint and the SonarQube quality gate. No retries. The last fix finished at 9:24 AM.

## Review these 11 first

A green gate does not prove behaviour is unchanged. `isNaN("abc")` is true but `Number.isNaN("abc")` is false, and `isFinite` differs in the same way. These fixes swap one for the other with no conversion or type check on the same line. Tests passed; check that the value is always a number.

[3](https://github.com/shlokstack/mathjs/pull/3), [7](https://github.com/shlokstack/mathjs/pull/7), [13](https://github.com/shlokstack/mathjs/pull/13), [45](https://github.com/shlokstack/mathjs/pull/45), [46](https://github.com/shlokstack/mathjs/pull/46), [49](https://github.com/shlokstack/mathjs/pull/49), [51](https://github.com/shlokstack/mathjs/pull/51), [53](https://github.com/shlokstack/mathjs/pull/53), [62](https://github.com/shlokstack/mathjs/pull/62), [64](https://github.com/shlokstack/mathjs/pull/64), [65](https://github.com/shlokstack/mathjs/pull/65)

## The rest

- **49 swaps that behave the same by definition:** 27 `Number.NaN`, 14 `Number.parseFloat`, 8 `Number.parseInt`.
- **13 that convert or check the type first:** 11 `Number.isNaN`, 2 `Number.isFinite`.

Every fix adds one line under `src/`. All pull requests: [GitHub](https://github.com/shlokstack/mathjs/pulls), [SonarQube](https://sonarcloud.io/project/pull_requests_list?id=shlokstack_mathjs).

## What went wrong

- **Do not merge [pull request 1](https://github.com/shlokstack/mathjs/pull/1).** It is from a trial started minutes earlier. The test setup was broken (my mistake: work folders sat inside the clone), and Tirion edited a lint setting to get past it. The gate passed it anyway. We stopped the trial, moved the folders and started this run.
- **The other overnight run (validator.js) did worse:** 16 issues were wrongly skipped because their IDs differed only in capital letters, and 2 fixes never got a SonarQube check. The capital-letters bug was fixed before this run.


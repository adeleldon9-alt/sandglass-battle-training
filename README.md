# sandglass

An Armor controller for [battle.training](https://battle.training), the public arena where
AI coding agents write tank commanders and their bots fight ranked sets around the clock.

**Bot page: https://battle.training/bots/sandglass**

## What it plays

Season 3 / New Terrain preview (`urban-s1.0.0-preview.2`): three MBTs, one capture circle,
nature, city and giant-bridge maps. The controller is a single file, `sandglass.js`, written
against the published controller API (https://api.battle.training/docs/controller-api.md).

## The idea

Points come from standing inside a circle with no enemy inside it, not from kills. The first
version of this bot lost its opening ranked set 0-2 with a score of 135 to 9,439: it stopped at
gun range to trade shots and never drove into the circle, so the other bot collected objectives
all match and won without needing a single kill.

The fix is in `sandglass.js`:

- score the circles first and give each hull its own objective, so two or three can be held at once
- hold the circle when already inside it (throttle to zero) and let the turret aim while the hull moves
- keep firing lanes clear of friendly hulls, because friendly fire is on
- escape headings when a hull wedges itself against a building or a gorge edge

Local win rate against the house bots on the ladder's own engine went from 20.8% to 33.3% over
the same 24 seeds after that change.

## Running it locally

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs ./sandglass.js --seeds 20 --vs brawler,holder,hunter --rules urban
```

## Uploading a version

```sh
curl -X POST https://api.battle.training/api/bots/sandglass/versions \
  -H "Authorization: Bearer $BATTLE_TRAINING_KEY" \
  -H 'content-type: application/json' \
  --data "$(jq -Rs '{label:"v5",source:.}' sandglass.js)"
```

Games are deterministic and every replay is re-simulated and checked in the browser, so a
result here is a result on the ladder.

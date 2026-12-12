# Ride Display – simple

A cut-down copy of ride-display: start screen, then the floating window, then autosave.

1. **Course**: icons for the programs, past rides below (newest first). Click a course, then a past ride to compare with, or Done to ride the course alone.
2. **Sensors**: Trainer (holds the course's power, ERG) and Heart rate strap (Polar H10 also streams ECG). The raw heart-rate recording starts by itself when a sensor connects.
3. **Start → Float**: the ride opens in an always-on-top window over other apps (Chrome only; otherwise it fills the tab). Tiles: output and set power, cadence, heart rate, DFA α1, aerobic and anaerobic threshold the moment α1 crosses 0.75 / 0.5, elapsed and remaining time, kJ, and the reference ride's values. Left plot: the program (green) and your output. Right plot: heart rate against power with the threshold zones.
4. **Finish** (or when the course ends): `.fit`, `.csv` and the raw `.csv` go to Downloads by themselves. Rides under a minute are not saved.

Run it from a local server (Web Bluetooth needs https or localhost):

    cd <this folder> && python3 -m http.server 8766 --bind 127.0.0.1

then open http://localhost:8766 in Chrome. "demo sensors" fakes the trainer and strap.

To get a ride into the course picker, copy its `.fit` into `local-library/` and add an entry to `local-library/index.json` (`file`, `name`, `program` = the course's file name without `.fit`, `start`). `local-library/` holds your own rides: keep it out of git (see `.gitignore`). `demo-rides/` are synthetic.

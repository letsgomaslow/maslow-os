echo "Turn on Maslow Hands as the assistant where it is installed and not set up yet"

# A fresh install does this at first run (install/user/first-run/enable-maslow-hands.sh).
# An existing install that gets the maslow-hands package later gets the same
# step once. The script leaves a user whose Hands settings already exist alone,
# and Hub's setup refuses kiosks and machines with the laptop test kit. Turning
# Hands on is a convenience, not state a later migration relies on, so a refusal
# is reported and the migration still completes; Hub's Hands page can turn it
# on later.

if omarchy-pkg-present maslow-hands; then
  bash "$OMARCHY_PATH/install/user/first-run/enable-maslow-hands.sh" || true
fi

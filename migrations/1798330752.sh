echo "Turn on Maslow Hands as the assistant where it is installed and not on yet"

# A fresh install does this at first run (install/user/first-run/enable-maslow-hands.sh).
# This migration runs that step once, when the update that carries it is
# applied. It acts only on machines that already have the maslow-hands package
# and a Hub that supports Hands at that moment; a package installed later does
# not trigger it (Hub's Hands page turns Hands on then). The script acts only
# where no Hands settings exist yet (or its own first run left `on` unfinished),
# so a user whose Hands is on, or who turned it off, is left alone. Hub's setup
# refuses kiosks and machines
# with the laptop test kit. Turning Hands on is a convenience, not state a later
# migration relies on, so a refusal is reported and the migration still
# completes.

if omarchy-pkg-present maslow-hands; then
  bash "$OMARCHY_PATH/install/user/first-run/enable-maslow-hands.sh" || true
fi

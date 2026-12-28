pragma Singleton
import QtQuick
QtObject {
  property var screens: Bus.screens
  function env(n) { return Bus.env[n] || "" }
}

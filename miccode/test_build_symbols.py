import json
import tempfile
import unittest
from pathlib import Path

import build_symbols


class DiscoverModulesTests(unittest.TestCase):
    def test_discovers_current_and_future_runtime_modules_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in (
                "UnityEngine.CoreModule.xml",
                "UnityEngine.UIElementsModule.xml",
                "UnityEngine.FutureModule.xml",
                "UnityEditor.CoreModule.xml",
                "OtherModule.xml",
            ):
                (root / name).touch()

            self.assertEqual(
                build_symbols.discover_modules(directory),
                [
                    "UnityEngine.CoreModule.xml",
                    "UnityEngine.FutureModule.xml",
                    "UnityEngine.UIElementsModule.xml",
                ],
            )

    def test_build_indexes_members_from_modules_outside_old_allowlist(self):
        fixture = '''<doc><members>
          <member name="T:UnityEngine.ExampleWidget"><summary>widget</summary></member>
          <member name="M:UnityEngine.ExampleWidget.SetValue(System.Int32)">
            <summary>set it</summary><param name="value">value</param>
          </member>
        </members></doc>'''
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            module = root / "UnityEngine.FutureModule.xml"
            module.write_text(fixture, encoding="utf-8")
            editor_module = root / "UnityEditor.FutureModule.xml"
            editor_module.write_text(
                '<doc><members><member name="T:UnityEditor.ShouldNotAppear" />'
                "</members></doc>", encoding="utf-8"
            )
            output = root / "symbols.json"

            data = build_symbols.build(directory, str(output))
            serialized = json.loads(output.read_text(encoding="utf-8"))

            self.assertEqual(data["meta"]["modules"], [module.name])
            self.assertIn("ExampleWidget", data["t"])
            self.assertEqual(
                data["s"]["ExampleWidget.SetValue"][0]["s"],
                "(int value)",
            )
            self.assertEqual(serialized["s"]["ExampleWidget.SetValue"][0]["d"], "set it")
            self.assertNotIn("ShouldNotAppear", data["t"])

    def test_requires_a_managed_module_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(FileNotFoundError):
                build_symbols.build(directory, str(Path(directory) / "symbols.json"))


if __name__ == "__main__":
    unittest.main()

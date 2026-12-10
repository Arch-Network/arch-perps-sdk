import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile


def test_wheel_installs_without_a_source_checkout(tmp_path):
    project = Path(__file__).resolve().parents[1]
    wheels = tmp_path / "wheels"
    subprocess.run(
        [
            sys.executable,
            "-m",
            "build",
            "--wheel",
            "--no-isolation",
            "--outdir",
            str(wheels),
            str(project),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    (wheel,) = wheels.glob("*.whl")
    with zipfile.ZipFile(wheel) as archive:
        assert "arch_perps_sdk/program_errors.json" in archive.namelist()
        assert "arch_perps_sdk/py.typed" in archive.namelist()
        assert not any(
            "typescript" in name or "tests/" in name for name in archive.namelist()
        )
    consumer = tmp_path / "consumer"
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pip",
            "install",
            "--no-deps",
            "--no-compile",
            "--target",
            str(consumer),
            str(wheel),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    script = """
import asyncio, json
from pathlib import Path
import arch_perps_sdk
from arch_perps_sdk import Agent, PerpsSdk, trades, trading_summary, math
from arch_perps_sdk.errors import program_tables
async def main():
    async with PerpsSdk(validator_rpc="https://node.test", indexer_rpc="https://indexer.test/rpc", indexer_rest="https://indexer.test") as sdk:
        assert sdk.create_agent().public_key
        assert len(Agent("11" * 32).public_key) == 64
        assert program_tables(sdk.registry["program_id"])
    print(json.dumps({"module": str(Path(arch_perps_sdk.__file__).resolve())}))
asyncio.run(main())
"""
    env = {**os.environ, "PYTHONPATH": str(consumer), "PYTHONDONTWRITEBYTECODE": "1"}
    result = subprocess.run(
        [sys.executable, "-c", script],
        cwd=tmp_path,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )
    assert Path(json.loads(result.stdout)["module"]).is_relative_to(consumer)

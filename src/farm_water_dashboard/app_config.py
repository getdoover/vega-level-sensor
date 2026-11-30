from pathlib import Path

from pydoover import config
from pydoover.processor import ExtendedPermissionsConfig


class StorageSource(config.Object):
    name = config.String(
        "Name",
        default=None,
        description="Label for this storage. Defaults to the device name.",
    )
    device = config.Device(
        "Device",
        description="Device that publishes the volume. It must also be granted in Devices above.",
    )
    volume_tag = config.String(
        "Volume Tag",
        description="Tag holding the current volume, as app_key.tag_name, e.g. analog_level_sensor_2.level_volume.",
    )
    full_capacity = config.Number(
        "Full Capacity",
        default=None,
        description="Volume when full, in the dashboard unit. Leave blank to read it from Full Capacity Tag.",
    )
    full_capacity_tag = config.String(
        "Full Capacity Tag",
        default=None,
        description="Tag holding the full volume, as app_key.tag_name. Used when Full Capacity is blank.",
    )
    multiplier = config.Number(
        "Multiplier",
        default=1.0,
        description=(
            "Scales the tag values into the dashboard unit, e.g. 0.000001 for a tag in L "
            "on an ML dashboard. Not applied to Full Capacity."
        ),
    )


class FarmWaterDashboardConfig(config.Schema):
    extended_permissions = ExtendedPermissionsConfig(
        extra_fields=[
            "type__name",
            "app_installs__name",
            "app_installs__display_name",
            "app_installs__application_name",
            "group__id",
            "id",
            "name",
            "display_name",
        ]
    )

    default_history_days = config.Integer(
        "Default History Days",
        default=7,
        minimum=1,
        maximum=30,
        description="Default period shown in the farm and dam/device capacity graphs.",
    )

    title = config.String(
        "Title",
        default="Stored Water",
        description="Heading for the dashboard, e.g. Stored Water or Stored Diesel.",
    )

    unit = config.String(
        "Unit",
        default="ML",
        description="Volume unit label. Must match the devices' volume tags: ML for Vega, L for Agbot and Analog Level Sensor.",
    )

    storages = config.Array(
        "Storages",
        element=StorageSource("Storage"),
        default=[],
        description=(
            "Optional. List storages explicitly to chart any device and volume tag, "
            "including several on one device. When empty, every permitted device "
            "running Vega Level Sensor, Agbot or Analog Level Sensor is shown."
        ),
    )

    position = config.ApplicationPosition()


def export():
    FarmWaterDashboardConfig.export(
        Path(__file__).parents[2] / "doover_config.json",
        "farm_water_dashboard",
    )

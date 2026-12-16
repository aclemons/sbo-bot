import asyncio
from typing import TYPE_CHECKING, Any

import aiohttp
import structlog
from fastapi import status

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

    from aiohttp import ClientSession

    from sbobot.config import JenkinsConfiguration
    from sbobot.parser import BuildCommand

log = structlog.get_logger()

JENKINS_JOB_NAME = "slackbuilds.org-pr-check-build-package"


class JenkinsRequestError(Exception):
    """Jenkins did not respond successfully to a build request."""

    def __init__(self, *, arch: str, reason: str) -> None:
        super().__init__(f"{arch}: {reason}")
        self.arch = arch
        self.reason = reason


def parse_alert_users(value: str | None) -> list[str]:
    return [user.strip() for user in (value or "").split(",") if user.strip()]


def build_failure_comment(
    *, alert_users: "Sequence[str]", failures: "Sequence[JenkinsRequestError]"
) -> str:
    mentions = " ".join(f"@{user}" for user in alert_users)
    details = ", ".join(f"{failure.arch}: {failure.reason}" for failure in failures)

    return (
        f"{mentions} Jenkins did not respond successfully when queueing the "
        f"requested build ({details})."
    )


def _is_triggered(data: Any) -> bool:  # noqa: ANN401
    if not isinstance(data, dict):
        return False

    jobs = data.get("jobs")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
    if not isinstance(jobs, dict):
        return False

    job = jobs.get(JENKINS_JOB_NAME)  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
    if not isinstance(job, dict):
        return False

    return job.get("triggered") is True  # pyright: ignore[reportUnknownMemberType]


async def schedule_builds(  # noqa: PLR0913
    *,
    command: "BuildCommand",
    http_client: "ClientSession",
    jenkins_configuration: "JenkinsConfiguration",
    id_keys: tuple[str, str],
    on_all_success: "Callable[[], Awaitable[None]]",
    on_jenkins_failure: "Callable[[list[JenkinsRequestError]], Awaitable[None]] | None" = None,
) -> None:
    mr_key, issue_key = id_keys

    async def schedule_job(build_arch: str) -> bool:
        log.info(
            "Triggering job for package",
            action=command.command,
            package=command.target,
            arch=build_arch,
        )

        request_data = {
            "build_arch": build_arch,
            mr_key: None if command.mr_id is None else command.mr_id,
            issue_key: None if command.issue_id is None else command.issue_id,
            "build_package": command.target,
            "action": command.command,
            "repo": command.repo,
        }

        try:
            response = await http_client.post(
                url=jenkins_configuration.webhook_url,
                json=request_data,
                headers={"token": jenkins_configuration.webhook_secret},
            )
        except (aiohttp.ClientError, TimeoutError) as exc:
            log.warning(
                "Jenkins request failed.",
                action=command.command,
                package=command.target,
                arch=build_arch,
                error=repr(exc),
            )

            raise JenkinsRequestError(arch=build_arch, reason="request failed") from exc

        if response.status != status.HTTP_200_OK:
            log.warning(
                "Jenkins responded with unexpected status.",
                action=command.command,
                package=command.target,
                arch=build_arch,
                status=response.status,
            )

            raise JenkinsRequestError(arch=build_arch, reason=f"HTTP {response.status}")

        try:
            data = await response.json()
        except (aiohttp.ClientError, ValueError) as exc:
            log.warning(
                "Jenkins response could not be parsed.",
                action=command.command,
                package=command.target,
                arch=build_arch,
                error=repr(exc),
            )

            raise JenkinsRequestError(
                arch=build_arch, reason="invalid response"
            ) from exc

        log.info(
            "Received jenkins response",
            action=command.command,
            package=command.target,
            arch=build_arch,
            request=request_data,
            data=data,
        )

        if _is_triggered(data):
            log.info(
                "Build was successfully scheduled.",
                action=command.command,
                package=command.target,
                arch=build_arch,
            )

            return True

        log.info(
            "No job triggered.",
            action=command.command,
            package=command.target,
            arch=build_arch,
        )

        return False

    tasks: list[asyncio.Task[bool]] = [
        asyncio.create_task(schedule_job(build_arch)) for build_arch in command.arches
    ]

    success_count = 0
    failures: list[JenkinsRequestError] = []
    if tasks:
        await asyncio.wait(tasks)

        # go through tasks in the order they were started so the arches are listed in a fixed order
        for task in tasks:
            exc = task.exception()
            if isinstance(exc, JenkinsRequestError):
                failures.append(exc)

            elif exc is not None:
                raise exc

            elif task.result():
                success_count += 1

    if failures:
        if on_jenkins_failure is not None:
            await on_jenkins_failure(failures)

        return

    if success_count == len(command.arches):
        await on_all_success()

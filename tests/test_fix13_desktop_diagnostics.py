import pytest
from desktop_agent.main import sanitize_diagnostic, _short_args


def test_sanitize_diagnostic_paths():
    msg = r"Failed to open C:\Users\Admin\Desktop\secret_token.txt file"
    sanitized = sanitize_diagnostic(msg)
    assert r"C:\Users\Admin" not in sanitized
    assert "[PATH]" in sanitized

    unix_msg = "Error reading /home/user/.ssh/authorized_keys"
    sanitized_unix = sanitize_diagnostic(unix_msg)
    assert "/home/user/.ssh" not in sanitized_unix
    assert "[PATH]" in sanitized_unix


def test_sanitize_diagnostic_tokens():
    msg = "Token was myraa_at_1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef and key AIzaSyA12345678901234567890123456789012"
    sanitized = sanitize_diagnostic(msg)
    assert "myraa_at_" not in sanitized
    assert "AIzaSy" not in sanitized
    assert "[REDACTED_TOKEN]" in sanitized
    assert "[REDACTED_KEY]" in sanitized


def test_short_args_redaction():
    args = {
        "normal_param": "hello world",
        "password": "supersecretpassword123",
        "api_key": "my_api_key_456",
        "auth_token": "myraa_at_secret",
        "secret_path": r"C:\Users\Admin\Documents\data.json",
    }
    shortened = _short_args(args)
    assert "supersecretpassword123" not in shortened
    assert "password=[REDACTED]" in shortened
    assert "api_key=[REDACTED]" in shortened
    assert "auth_token=[REDACTED]" in shortened
    assert "secret_path=[REDACTED]" in shortened
    assert "hello world" in shortened

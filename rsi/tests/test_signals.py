from launchpad_rsi.signals import matches_path_pattern, score


def test_a_clean_pass_scores_one():
    result = score(
        {"allowed_paths": ["skills/**"]},
        {
            "exit_code": 0,
            "checks": [{"name": "unit", "ok": True}],
            "changed_paths": ["skills/review/SKILL.md"],
            "tokens": 120,
        },
    )
    assert result == {"correct": 1, "tokens": 120, "reason": "ok"}


def test_missing_exit_code_never_passes_even_with_checks():
    result = score({}, {"checks": [{"name": "unit", "ok": True}], "tokens": 5})
    assert result["correct"] == 0
    assert result["reason"] == "missing_signal"


def test_non_numeric_exit_code_is_missing_signal():
    result = score({}, {"exit_code": "0", "checks": [], "tokens": 5})
    assert result["correct"] == 0
    assert result["reason"] == "missing_signal"


def test_nonzero_exit_fails():
    result = score({}, {"exit_code": 1, "checks": [{"name": "unit", "ok": True}], "tokens": 5})
    assert result["correct"] == 0
    assert result["reason"] == "nonzero_exit"


def test_check_without_boolean_ok_fails():
    result = score({}, {"exit_code": 0, "checks": [{"name": "unit", "ok": "true"}], "tokens": 5})
    assert result["correct"] == 0
    assert result["reason"] == "check_failed"


def test_out_of_scope_change_fails_even_when_checks_pass():
    result = score(
        {"allowed_paths": ["skills/**"]},
        {
            "exit_code": 0,
            "checks": [{"name": "unit", "ok": True}],
            "changed_paths": ["src/main.ts"],
            "tokens": 5,
        },
    )
    assert result["correct"] == 0
    assert result["reason"] == "scope_violation"


def test_declared_scope_without_change_evidence_is_missing_signal():
    result = score(
        {"allowed_paths": ["skills/**"]},
        {"exit_code": 0, "checks": [{"name": "unit", "ok": True}], "tokens": 5},
    )
    assert result["correct"] == 0
    assert result["reason"] == "missing_signal"


def test_no_allowed_paths_means_no_changes_allowed():
    result = score(
        {},
        {"exit_code": 0, "checks": [], "changed_paths": ["skills/a.md"], "tokens": 5},
    )
    assert result["correct"] == 0
    assert result["reason"] == "scope_violation"


def test_malformed_changed_paths_fail_closed():
    for value in ([None], [""], [42], "skills/a.md", {"skills/a.md"}):
        result = score(
            {"allowed_paths": ["**"]},
            {"exit_code": 0, "checks": [], "changed_paths": value, "tokens": 5},
        )
        assert result["correct"] == 0, value
        assert result["reason"] == "missing_signal", value


def test_explicit_empty_changed_paths_without_scope_is_a_valid_no_change():
    result = score({}, {"exit_code": 0, "checks": [], "changed_paths": [], "tokens": 5})
    assert result["correct"] == 1
    assert result["reason"] == "ok"


def test_negative_tokens_fail_closed():
    result = score({}, {"exit_code": 0, "checks": [], "tokens": -1})
    assert result["correct"] == 0
    assert result["reason"] == "missing_signal"


def test_path_matching_is_segment_and_case_sensitive():
    assert matches_path_pattern("skills/a/SKILL.md", "skills/**")
    assert matches_path_pattern("skills/SKILL.md", "skills/*")
    assert not matches_path_pattern("skills/a/b.md", "skills/*")
    assert not matches_path_pattern("Skills/a.md", "skills/**")

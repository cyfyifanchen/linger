package localmodels

import "testing"

func TestPrometheusActivitySamples(t *testing.T) {
	const metric = "llamacpp:requests_processing"
	for _, tc := range []struct {
		sample string
		idle   bool
		valid  bool
	}{
		{`{pool="} 0 x"} 1`, false, true},
		{`{pool="escaped \" } 0 x",path="a\\b"} 1`, false, true},
		{`{pool="} 1 x", path="a\\b"} 0 123456`, true, true},
		{" 0.0e+2", true, true},
		{`{pool="broken} 0`, false, false},
		{`{pool="broken" 0`, false, false},
		{`{pool="a\q"} 0`, false, false},
		{`{pool=broken} 0`, false, false},
		{`{pool="x"}0`, false, false},
		{" 0 garbage", false, false},
		{" 0 123 garbage", false, false},
		{" 0 0.5", false, false},
		{" 0 9999999999999999999999999", false, false},
		{" NaN", false, true},
		{" +Inf", false, true},
		{" bad", false, false},
	} {
		t.Run(tc.sample, func(t *testing.T) {
			line := metric + tc.sample
			name, value, ok := parsePrometheusSample(line)
			if ok != tc.valid || ok && (name != metric || (value == 0) != tc.idle) {
				t.Errorf("sample = %q %v, valid = %t", name, value, ok)
			}
			if idle := idleRequestCounters([]byte(line + "\nllamacpp:requests_deferred 0")); idle != tc.idle {
				t.Errorf("idle = %t", idle)
			}
		})
	}
}

func TestIdleCountersRequireCompletePrometheusBody(t *testing.T) {
	const counters = "llamacpp:requests_processing 0\nllamacpp:requests_deferred 0\n"
	if !idleRequestCounters([]byte(counters + "# TYPE bytes gauge\n\nbytes{slot=\"a\"} 42\n")) {
		t.Fatal("valid unrelated metric prevented an idle observation")
	}
	for _, malformed := range []string{"unrelated 1 trailing", "garbage", "bytes{label=\"broken} 12"} {
		if idleRequestCounters([]byte(counters + malformed)) {
			t.Errorf("malformed sample %q allowed an idle switch", malformed)
		}
	}
}

func TestIdleCountersIgnoreNonFiniteUnrelatedSamples(t *testing.T) {
	const zero = "llamacpp:requests_processing 0\nllamacpp:requests_deferred 0\n"
	for _, extra := range []string{`summary{quantile="0.5"} NaN`, `histogram_bucket{le="+Inf"} +Inf`, `other{label="x"} -Inf`} {
		if !idleRequestCounters([]byte(zero + extra + "\n")) {
			t.Errorf("valid unrelated sample rejected: %s", extra)
		}
	}
	for _, value := range []string{"NaN", "+Inf", "-Inf", "1", "broken"} {
		for _, target := range []string{"llamacpp:requests_processing", "llamacpp:requests_deferred"} {
			body := "llamacpp:requests_processing 0\nllamacpp:requests_deferred 0\n" + target + " " + value + "\n"
			if idleRequestCounters([]byte(body)) {
				t.Errorf("unsafe target accepted: %s %s", target, value)
			}
		}
	}
}

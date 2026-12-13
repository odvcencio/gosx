package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	_ "m31labs.dev/gosx/examples/dashboard/modules"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/strictcheck"
)

// dashboardConversionGolden is the dashboard root page's rendered output,
// captured from app/page.gsx BEFORE gosx#248's conversion — when Page was
// `func Page() Node` reading `data.users`/`data.active`/`data.revenue`/
// `data.growth` from a Load hook returning map[string]string — with the
// footer's live clock read normalized to TIME and the framework
// version normalized to VERSION.
//
// This is the task's required proof: not that app/page.gsx compiles as
// `component Page(props: PageProps)`, but that it renders BYTE-IDENTICAL
// output once converted, reading the same Load hook's data through typed,
// proven props instead of the untyped `data` binding.
const dashboardConversionGolden = `<div class="layout"> <aside class="sidebar"> <h2>GoSX Dashboard</h2> <nav> <a href="/">Home</a> <a href="/users">Users</a> <a href="/users/new">New User</a> <a href="/counter">Counter</a> <a href="/kitchen-sink">Kitchen Sink</a> <a href="/settings">Settings</a> </nav> </aside> <main class="main">  <h1>Dashboard</h1> <div class="grid"> <div class="card"> <h3>Users</h3> <div class="stat">1,247</div> </div> <div class="card"> <h3>Active</h3> <div class="stat">892</div> </div> <div class="card"> <h3>Revenue</h3> <div class="stat">$48,290</div> </div> <div class="card"> <h3>Growth</h3> <div class="stat">+12.5%</div> </div> </div> <div class="card"> <h3>Recent Activity</h3> <table> <thead> <tr> <th>User</th> <th>Action</th> <th>When</th> </tr> </thead> <tbody> <tr> <td>Alice</td> <td>Created account</td> <td>2 min ago</td> </tr> <tr> <td>Bob</td> <td>Updated profile</td> <td>15 min ago</td> </tr> <tr> <td>Carol</td> <td>Uploaded document</td> <td>1 hour ago</td> </tr> <tr> <td>Dave</td> <td>Changed settings</td> <td>3 hours ago</td> </tr> <tr> <td>Eve</td> <td>Logged in</td> <td>5 hours ago</td> </tr> </tbody> </table> </div>  <div class="footer">GoSX VERSION — Server rendered at TIME</div> </main> </div>`

var dashboardFooterClockRE = regexp.MustCompile(`Server rendered at \d{2}:\d{2}:\d{2}`)

// dashboardFooterVersionRE normalizes the framework version the footer
// stamps. The golden proves the strict-props conversion renders identical
// BYTES; the running version is incidental to that claim, exactly like the
// clock above. Pinning it made every release fail this test until someone
// hand-edited the golden — it broke the v0.51.0 release.
var dashboardFooterVersionRE = regexp.MustCompile(`GoSX v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?`)

// TestDashboardRootPageStrictPropsMatchLegacyBytes renders app/'s converted
// strict Page entry through the real Router.AddDir file-routing path (the
// same path main() builds) and asserts the response body, with the
// footer's live clock read normalized, is byte-identical to
// dashboardConversionGolden.
func TestDashboardRootPageStrictPropsMatchLegacyBytes(t *testing.T) {
	router := route.NewRouter()
	router.SetLayout(func(ctx *route.RouteContext, content gosx.Node) gosx.Node {
		return content
	})
	if err := router.AddDir("app", route.FileRoutesOptions{}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	handler, err := router.BuildChecked()
	if err != nil {
		t.Fatalf("BuildChecked: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}

	got := dashboardFooterClockRE.ReplaceAllString(rec.Body.String(), "Server rendered at TIME")
	got = dashboardFooterVersionRE.ReplaceAllString(got, "GoSX VERSION")
	if got != dashboardConversionGolden {
		t.Fatalf("rendered body does not byte-match the pre-conversion golden.\ngot:  %s\nwant: %s", got, dashboardConversionGolden)
	}
}

func TestDashboardHandwrittenIslandMarkersRender(t *testing.T) {
	for _, tc := range []struct {
		name     string
		page     func(*island.Renderer) gosx.Node
		handlers []string
	}{
		{"counter", func(r *island.Renderer) gosx.Node { return CounterPage(0, r) }, []string{"decrement", "increment"}},
		{"kitchen sink", KitchenSinkPage, []string{"addItem", "clearAll", "updateName", "fillName", "validateForm", "removeLastItem", "clearItems"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := gosx.RenderHTML(tc.page(island.NewRenderer("test")))
			for _, handler := range tc.handlers {
				if !strings.Contains(got, `data-gosx-on-click="`+handler+`"`) && !strings.Contains(got, `data-gosx-on-input="`+handler+`"`) {
					t.Fatalf("missing handler %s: %s", handler, got)
				}
			}
		})
	}
}

func TestDashboardNewUserFormKeepsSelectedRoleAndLinksErrors(t *testing.T) {
	if err := strictcheck.CheckFile(t.Context(), "app/users/new/page.gsx"); err != nil {
		t.Fatal(err)
	}
	router := route.NewRouter()
	if err := router.AddDir("app", route.FileRoutesOptions{}); err != nil {
		t.Fatal(err)
	}
	routes, err := router.BuildChecked()
	if err != nil {
		t.Fatal(err)
	}
	handler, err := dashboardSessionRoutes(routes)
	if err != nil {
		t.Fatal(err)
	}

	initial := httptest.NewRecorder()
	handler.ServeHTTP(initial, httptest.NewRequest("GET", "http://dashboard.test/users/new", nil))
	if initial.Code != http.StatusOK || !strings.Contains(initial.Body.String(), `<label for="new-user-role">Role</label>`) ||
		strings.Contains(initial.Body.String(), `aria-invalid=`) {
		t.Fatalf("initial form: %d %s", initial.Code, initial.Body.String())
	}

	values := url.Values{"email": {"a@example.test"}, "role": {"admin"}}
	post := httptest.NewRequest("POST", "http://dashboard.test/users/new/__actions/createUser", strings.NewReader(values.Encode()))
	post.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	post.Header.Set("Origin", "http://dashboard.test")
	for _, cookie := range initial.Result().Cookies() {
		post.AddCookie(cookie)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, post)
	if response.Code != http.StatusSeeOther {
		t.Fatalf("submit: %d %s", response.Code, response.Body.String())
	}

	get := httptest.NewRequest("GET", "http://dashboard.test/users/new", nil)
	for _, cookie := range response.Result().Cookies() {
		get.AddCookie(cookie)
	}
	page := httptest.NewRecorder()
	handler.ServeHTTP(page, get)
	if page.Code != http.StatusOK {
		t.Fatalf("form after validation: %d %s", page.Code, page.Body.String())
	}
	body := page.Body.String()
	for _, want := range []string{
		`<option value="admin" selected`,
		`aria-invalid="true" aria-describedby="new-user-name-error"`,
		`<p id="new-user-name-error" class="form-error">Name is required.</p>`,
		`value="a@example.test"`,
		`name="csrf_token"`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("form after validation is missing %s: %s", want, body)
		}
	}

	token := regexp.MustCompile(`name="csrf_token" value="([^"]+)"`).FindStringSubmatch(body)
	if len(token) != 2 {
		t.Fatal("validation form is missing a CSRF token")
	}
	values.Set("name", "Ada")
	values.Set("csrf_token", token[1])
	retry := httptest.NewRequest("POST", post.URL.String(), strings.NewReader(values.Encode()))
	retry.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	retry.Header.Set("Origin", "http://dashboard.test")
	cookies := page.Result().Cookies()
	if len(cookies) == 0 {
		cookies = response.Result().Cookies()
	}
	for _, cookie := range cookies {
		retry.AddCookie(cookie)
	}
	result := httptest.NewRecorder()
	handler.ServeHTTP(result, retry)
	if result.Code != http.StatusSeeOther || result.Header().Get("Location") != "/users" {
		t.Fatalf("resubmit: %d %s", result.Code, result.Body.String())
	}
}

func TestDashboardCreateUserAppearsInUsersSearch(t *testing.T) {
	router := route.NewRouter()
	if err := router.AddDir("app", route.FileRoutesOptions{}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	routes, err := router.BuildChecked()
	if err != nil {
		t.Fatalf("BuildChecked: %v", err)
	}
	handler, err := dashboardSessionRoutes(routes)
	if err != nil {
		t.Fatalf("dashboardSessionRoutes: %v", err)
	}

	initial := httptest.NewRecorder()
	handler.ServeHTTP(initial, httptest.NewRequest("GET", "http://dashboard.test/users/new", nil))
	if initial.Code != http.StatusOK {
		t.Fatalf("initial form: %d %s", initial.Code, initial.Body.String())
	}
	// The CSRF token is issued on the validation round-trip (see
	// TestDashboardNewUserFormKeepsSelectedRoleAndLinksErrors): submit
	// without a name first, then read the token off the re-rendered form.
	values := url.Values{"email": {"ada.created@example.test"}, "role": {"editor"}}
	post := httptest.NewRequest("POST", "http://dashboard.test/users/new/__actions/createUser", strings.NewReader(values.Encode()))
	post.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	post.Header.Set("Origin", "http://dashboard.test")
	for _, cookie := range initial.Result().Cookies() {
		post.AddCookie(cookie)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, post)
	if response.Code != http.StatusSeeOther {
		t.Fatalf("validation submit: %d %s", response.Code, response.Body.String())
	}
	get := httptest.NewRequest("GET", "http://dashboard.test/users/new", nil)
	for _, cookie := range response.Result().Cookies() {
		get.AddCookie(cookie)
	}
	formPage := httptest.NewRecorder()
	handler.ServeHTTP(formPage, get)
	if formPage.Code != http.StatusOK {
		t.Fatalf("form after validation: %d %s", formPage.Code, formPage.Body.String())
	}
	token := regexp.MustCompile(`name="csrf_token" value="([^"]+)"`).FindStringSubmatch(formPage.Body.String())
	if len(token) != 2 {
		t.Fatal("validation form is missing a CSRF token")
	}
	values.Set("name", "Ada Created")
	values.Set("csrf_token", token[1])
	retry := httptest.NewRequest("POST", post.URL.String(), strings.NewReader(values.Encode()))
	retry.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	retry.Header.Set("Origin", "http://dashboard.test")
	cookies := formPage.Result().Cookies()
	if len(cookies) == 0 {
		cookies = response.Result().Cookies()
	}
	for _, cookie := range cookies {
		retry.AddCookie(cookie)
	}
	result := httptest.NewRecorder()
	handler.ServeHTTP(result, retry)
	if result.Code != http.StatusSeeOther || result.Header().Get("Location") != "/users" {
		t.Fatalf("createUser: %d %s", result.Code, result.Body.String())
	}

	search := httptest.NewRequest("GET", "http://dashboard.test/users?q=ada.created%40example.test", nil)
	for _, cookie := range result.Result().Cookies() {
		search.AddCookie(cookie)
	}
	page := httptest.NewRecorder()
	handler.ServeHTTP(page, search)
	if page.Code != http.StatusOK {
		t.Fatalf("search: %d %s", page.Code, page.Body.String())
	}
	body := page.Body.String()
	if count := strings.Count(body, "<td>ada.created@example.test</td>"); count != 1 {
		t.Fatalf("search found %d rows for the submitted email:\n%s", count, body)
	}
	for _, want := range []string{"Ada Created", "Editor"} {
		if !strings.Contains(body, want) {
			t.Fatalf("created row lacks %q:\n%s", want, body)
		}
	}
}

func TestDashboardUserBadge(t *testing.T) {
	router := route.NewRouter()
	if err := router.AddDir("app", route.FileRoutesOptions{}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	routes, err := router.BuildChecked()
	if err != nil {
		t.Fatalf("BuildChecked: %v", err)
	}
	handler, err := dashboardSessionRoutes(routes)
	if err != nil {
		t.Fatalf("dashboardSessionRoutes: %v", err)
	}

	page := httptest.NewRecorder()
	handler.ServeHTTP(page, httptest.NewRequest("GET", "http://dashboard.test/users", nil))
	if page.Code != http.StatusOK {
		t.Fatalf("users: %d %s", page.Code, page.Body.String())
	}
	body := page.Body.String()
	for _, tc := range []struct {
		name string
		want string
	}{
		{"Alice Johnson", `<span class="badge badge-active">Active</span>`},
		{"Carol Williams", `<span class="badge badge-inactive">Inactive</span>`},
	} {
		_, row, ok := strings.Cut(body, "<td>"+tc.name+"</td>")
		if !ok {
			t.Fatalf("user %q not found:\n%s", tc.name, body)
		}
		row, _, _ = strings.Cut(row, "</tr>")
		if !strings.Contains(row, tc.want) {
			t.Fatalf("user %q row missing badge %q: %q", tc.name, tc.want, row)
		}
	}
}

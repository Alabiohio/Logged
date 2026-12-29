# frozen_string_literal: true

require_relative "lib/logged_sdk"

Gem::Specification.new do |spec|
  spec.name = "logged_sdk"
  spec.version = LoggedSDK::VERSION
  spec.summary = "Ruby standard-library SDK for Logged v2"
  spec.description = "A dependency-free Ruby client for the Logged v2 ingestion API."
  spec.authors = ["Logged"]
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.1"
  spec.files = Dir["lib/**/*.rb", "README.md"]
  spec.require_paths = ["lib"]
end

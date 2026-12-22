REPO_ROOT := $(abspath ../..)
GIT_SHA := $(shell git -C $(REPO_ROOT) rev-parse --short=12 HEAD 2>/dev/null)

ifneq (,$(wildcard ../../.env))
    include ../../.env
endif

ifneq (,$(wildcard ../../.env.local))
    include ../../.env.local
endif

export

require = $(if $(strip $(1)),,$(error $(2) is required))
unexport require
$(call require,$(STAGE),STAGE)
$(call require,$(NAME),NAME)
$(call require,$(REGISTRY_HOST),REGISTRY_HOST)
$(call require,$(PLATFORM),PLATFORM)
$(call require,$(DOCKER),DOCKER)
$(call require,$(TAG),TAG)

REGISTRY := $(REGISTRY_HOST)
FULL_IMAGE_NAME := $(REGISTRY)/$(STAGE)/$(NAME):$(TAG)
SHA_IMAGE_NAME := $(if $(GIT_SHA),$(REGISTRY)/$(STAGE)/$(NAME):sha-$(GIT_SHA))
TAGS := -t $(FULL_IMAGE_NAME) $(if $(SHA_IMAGE_NAME),-t $(SHA_IMAGE_NAME))

build:
	$(DOCKER) buildx build \
	--push \
	--platform $(PLATFORM) \
	--build-arg STAGE=$(STAGE) \
	--secret id=npm_token,env=NODE_AUTH_TOKEN \
	$(TAGS) \
	-f $(abspath Dockerfile) $(abspath ../..)

all: build
